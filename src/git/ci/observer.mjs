/** @import { State, Run as RunType } from './types.d.ts' */

import { HOUR_MS, MINUTE_MS } from '#core/constants.mjs';
import { every } from '#core/schedule.mjs';
import { settingsFor, fingerprint, stale } from '#services/ci.mjs';

import { canAskAgain } from '../http.mjs';
import { accessHint, Limited, reasonOf } from './client.mjs';
import {
  CI_TICK_MS,
  CI_DEADLINE_MS,
  CI_DISCOVERY_MS,
  CI_REGISTRATION_MS,
  CI_FAILURE_THRESHOLD,
  CI_INITIAL_POLLS_MS,
} from './constants.mjs';
import { github, Unread } from './github.mjs';
import { repairAll } from './repair.mjs';
import { watchSteps } from './steps.mjs';

/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { Project } from '#services/types.d.ts' */
/** @import { CiHost, Context, Result, Watch, Snapshot } from './types.d.ts' */

/** @param {number} retries - Failures in a row
 * @returns {number} Pause before the next read */
const backoff = retries =>
  Math.min(CI_DISCOVERY_MS * 2 ** (Math.min(retries, 5) - 1), HOUR_MS);

const partHint =
  'Grant the project’s GitHub account read access to Actions and Checks, or choose the workflows to watch, then refresh CI.';

/** @param {unknown} error - Failed read
 * @returns {string} What was asked and what came back */
const detailOf = error =>
  error instanceof Unread ? error.message : reasonOf(error);

/** @param {Context} ctx - Daemon
 * @param {Watch} watch - Target
 * @param {string} reason - What failed
 * @param {string} [message] - Which work it stopped
 * @returns {void | undefined}
 */
const report = (
  ctx,
  watch,
  reason,
  message = 'Could not read CI from GitHub'
) =>
  ctx.log?.warn(
    { projectId: watch.project, commit: watch.target || undefined, reason },
    message
  );

/** @param {Snapshot} previous - Same branch
 * @param {Result} current - New observation
 * @param {number} now - Clock
 * @returns {Snapshot} Current incident and latest distinct runs */
export function transition(previous, current, now) {
  const { sha, state, runs } = current;
  const workflows = runs.filter(r => r.kind === 'workflow');
  const recent = (workflows.length ? workflows : runs).map(r => ({
    ...r,
    sha,
  }));
  const older = (previous.history ?? []).filter(
    r => !recent.some(n => n.id === r.id && n.kind === r.kind)
  );
  const history = [...recent, ...older]
    .toSorted((a, b) => (b.start ?? 0) - (a.start ?? 0))
    .slice(0, 10);
  const next = {
    ...previous,
    current,
    history,
    observedAt: now,
    last: undefined,
    problem: undefined,
    retries: undefined,
  };
  if (state === 'passing') {
    next.green = sha;
  }
  if (state === 'failing') {
    const run = runs.find(r => r.state === 'failing');
    const job = run?.failures[0]?.name;
    next.red = {
      sha,
      since: previous.red?.since ?? sha,
      at: previous.red?.sha === sha ? previous.red.at : now,
      url: current.url,
      detail: [run?.name, job].filter(Boolean).join(' / '),
    };
  } else {
    delete next.red;
  }
  return next;
}

const LIMITED = 'GitHub rate limited CI.';

/** Failures in a row of the same kind, this one included.
 * @param {Snapshot} old - Last observation
 * @param {boolean} limited - The account has to pause
 * @returns {number} Count */
const failuresInRow = ({ problem, retries = 0 }, limited) =>
  problem?.startsWith(LIMITED) === limited ? retries + 1 : 1;

/** A part is missing that a later read can bring.
 * @param {Snapshot} s - Current observation
 * @returns {boolean} True only for a retryable gap.
 */
const incomplete = s => s.current?.gap?.denied === false;

/**
 * @param {Snapshot} s - Current observation
 * @returns {boolean} True while the current run is queued or executing.
 */
const active = s =>
  s.current?.state === 'queued' || s.current?.state === 'running';

/** GitHub can register the runs of a new branch tip after the first read.
 * @param {Snapshot} s - Current observation
 * @returns {boolean}
 * True only during the registration window for an observed branch tip.
 */
const registering = ({ branch, current, observedAt, started }) =>
  branch !== undefined &&
  current?.state === 'none' &&
  observedAt !== undefined &&
  started !== undefined &&
  observedAt - started < CI_REGISTRATION_MS;

/** @param {Snapshot} old - Matching history
 * @param {number} now - Clock
 * @returns {boolean}
 * True after the current observation has crossed the CI deadline.
 */
const overdue = ({ current, started }, now) =>
  current !== undefined &&
  started !== undefined &&
  now - started >= CI_DEADLINE_MS;

/** Keep what was read, count the tries and say what happens next.
 * @param {Snapshot} old - Matching history
 * @param {Result} result - Observed commit
 * @param {boolean} same - The same commit as before
 * @returns {Pick<Snapshot,'current'|'retries'>} What changes */
const withGap = (old, result, same) => {
  const { gap } = result;
  if (!gap) {
    return { current: result, retries: undefined };
  }
  const retries = (same && old.current?.gap ? (old.retries ?? 0) : 0) + 1;
  const what = gap.denied ? partHint : nextStep(retries);
  const text = `${gap.text} ${what}`;

  return { current: { ...result, gap: { ...gap, text } }, retries };
};

/** @param {Snapshot} old - Matching history
 * @param {{sha:string,branch?:string}} tip - Commit to read
 * @returns {boolean} Whether the last observation is about it */
const isSameTip = (old, tip) =>
  tip.sha === old.current?.sha && old.branch === tip.branch;

/** @param {CiHost} host - Read-only adapter
 * @param {Watch} watch - Due target
 * @param {Project} project - Current project
 * @returns {Promise<{sha:string,branch?:string}>} Commit to read */
const tipOf = async (host, watch, project) => {
  if (watch.target) {
    return { sha: watch.target };
  }
  const tip = await host.head(project.defaultBranch);

  return tip;
};

/** @param {Context} ctx - Daemon
 * @param {Project} project - Current project
 * @param {Watch} watch - Due target
 * @param {{host:CiHost,tip:{sha:string,branch?:string},workflows:string[]}} options - Read-only adapter, commit to read and selection
 * @returns {Promise<boolean>} Whether a record changed */
const recordSteps = async (ctx, project, watch, { host, tip, workflows }) => {
  const { sha, branch } = tip;
  if (branch === undefined) {
    return false;
  }
  /** @param {unknown} error - Failed read
   * @returns {void} */
  const failed = error =>
    report(ctx, watch, detailOf(error), 'Could not read the failed CI steps');
  try {
    const options = { host, tip: { sha, branch }, workflows };
    const changed = await watchSteps(ctx, project, options, failed);
    return changed;
  } catch (error) {
    if (error instanceof Limited) {
      throw error;
    }
    failed(error);
    return false;
  }
};

/** @param {Context} ctx - Daemon
 * @param {Project} project - Current project
 * @param {Watch} watch - Due target
 * @param {{old:Snapshot,workflows:string[]}} options - Matching history and selection */
const observe = async (ctx, project, watch, { old, workflows }) => {
  const { ci } = ctx.services;
  const now = ctx.host.now();
  const expired = overdue(old, now);
  if (watch.target && expired) {
    await ci.save(watch, old, null);
    return;
  }
  const host = await github(ctx, project);
  const tip = await tipOf(host, watch, project);
  // A rerun can change a record without a new commit, and then the page has to
  // follow.
  const changed = await recordSteps(ctx, project, watch, {
    host,
    tip,
    workflows,
  });
  const same = !changed && isSameTip(old, tip);
  if (watch.due !== 0 && same && stopped(old, expired)) {
    await ci.save(watch, old, watch.target ? null : now + CI_DISCOVERY_MS);
    return;
  }
  const result = await host.result(tip.sha, workflows);
  const { next, due } = advance(watch, old, result, {
    now: ctx.host.now(),
    same,
    tip,
  });
  if (next.current?.gap) {
    report(ctx, watch, next.current.gap.text);
  } else if (!same || watch.due === 0 || old.current?.gap) {
    await backfill(ctx, watch, { host, next, workflows });
  }
  await ci.save(watch, next, due, next.current);
};

/** @param {Watch} watch - Due target
 * @param {Snapshot} old - Matching history
 * @param {Result} result - Observed commit
 * @param {{now:number,same:boolean,tip:{sha:string,branch?:string}}} timing - Branch and clock
 * @returns {{ next: { branch: string | undefined; retries?: number; current?: Result; source?: string; config?: string; problem?: string; observedAt?: number; last?: { sha: string; state: State; at?: number; }; history?: (RunType & { sha: string; })[]; red?: { sha: string; since: string; at: number; url?: string; detail: string; }; green?: string; started?: number; polls?: number; }; due: number | null; }}
 * The updated observation and its next poll timestamp.
 */
function advance(watch, old, result, { now, same, tip }) {
  const previous =
    old.branch === tip.branch
      ? old
      : { source: old.source, config: old.config };
  const next = {
    ...(watch.target
      ? { ...old, problem: undefined }
      : transition(previous, result, now)),
    ...withGap(old, result, same),
    branch: tip.branch,
  };
  const started = same ? old.started : undefined;
  next.started = started ?? now;
  next.polls = started !== undefined ? (old.polls ?? 0) + 1 : 0;
  const delay = CI_INITIAL_POLLS_MS[next.polls] ?? CI_DISCOVERY_MS;
  const idle = watch.target ? null : now + CI_DISCOVERY_MS;
  const end = next.started + CI_DEADLINE_MS;
  if (now < end && (active(next) || registering(next))) {
    return { next, due: Math.min(end, now + delay) };
  }
  return {
    next,
    due: incomplete(next) ? now + backoff(next.retries ?? 1) : idle,
  };
}

/** Only a failure that can pass on its own promises that.
 * @param {number} retries - Failures in a row
 * @returns {string} What happens next, or what to do */
const nextStep = retries =>
  retries < CI_FAILURE_THRESHOLD
    ? 'Retrying automatically.'
    : 'Check the project’s GitHub account, then refresh CI.';

/** Say what failed.
 * @param {unknown} error - Failed read
 * @param {number} retries - Failures in a row
 * @returns {string} Reason for the project page */
const problemOf = (error, retries) => {
  if (error instanceof Limited) {
    return `${LIMITED} Retrying automatically.`;
  }
  if (error instanceof Unread && error.denied) {
    return accessHint;
  }
  const passing = canAskAgain(error instanceof Unread ? error.cause : error);

  return `Could not read CI from GitHub. ${detailOf(error)} ${nextStep(passing ? retries : CI_FAILURE_THRESHOLD)}`;
};

/** @param {Context} ctx - Daemon
 * @param {Watch} watch - Due target */
const processWatch = async (ctx, watch) => {
  const { ci, projects } = ctx.services;
  const project = await projects.get(watch.project);
  const settings = settingsFor(project);
  if (!settings?.observe) {
    await ci.save(watch, {}, null);
    return;
  }
  const config = fingerprint(project);
  const matching =
    watch.snapshot.config === config
      ? watch.snapshot
      : { source: project.source, config };
  const old =
    watch.due === 0
      ? {
          ...matching,
          retries: undefined,
          started: undefined,
          polls: undefined,
        }
      : matching;
  try {
    await observe(ctx, project, watch, { old, workflows: settings.workflows });
  } catch (error) {
    const now = ctx.host.now();
    const limited = error instanceof Limited;
    const retries = failuresInRow(old, limited);
    const problem = problemOf(error, retries);
    report(ctx, watch, detailOf(error));
    const failed = watch.target
      ? { ...old, problem }
      : stale(matching, problem);
    if (problem === accessHint) {
      await ci.save(watch, failed, null);
      return;
    }
    const next = now + backoff(retries);
    const due = limited ? Math.max(error.until, retries > 1 ? next : 0) : next;
    await ci.save(watch, { ...failed, retries }, due);
  }
};

/** Enroll existing and newly imported GitHub repositories. A daemon that just
 * started asks again at once: an update can be what a failed read needed.
 * @param {Context} ctx - Daemon
 * @param {boolean} started - First pass of this daemon */
const seed = async ({ services }, started) => {
  const projects = await services.projects.list();
  const mains = await services.ci.mains();
  for (const project of projects) {
    const saved = mains.get(project.id);
    if (
      settingsFor(project)?.observe &&
      (saved?.config !== fingerprint(project) ||
        (saved.problem && (started || saved.current)) ||
        (started && saved.current?.gap))
    ) {
      await services.ci.schedule(project.id);
    }
  }
};

/** @param {Context} ctx - Daemon
 * @param {boolean} [scan] - Discover projects
 * @param {boolean} [started] - First pass of this daemon */
export async function poll(ctx, scan = false, started = false) {
  if (scan) {
    await seed(ctx, started);
  }
  const work = await ctx.services.ci.due();
  for (const watch of work) {
    // One project that cannot be saved must not keep the others waiting.
    try {
      await processWatch(ctx, watch);
    } catch (error) {
      report(ctx, watch, reasonOf(error), 'Could not observe CI');
    }
  }
}

/**
 * @param {Context & Pick<ModuleContext,'log'|'isLeader'>} ctx - Leader
 * @returns {NodeJS.Timeout} A handle that stops the periodic CI observer.
 */
export function startObserver(ctx) {
  let next = 0;

  return every(
    CI_TICK_MS,
    async () => {
      if (!ctx.isLeader()) {
        return;
      }
      const now = ctx.host.now();
      await poll(ctx, now >= next, next === 0);
      if (now >= next) {
        next = now + MINUTE_MS;
        await repairAll(ctx);
      }
    },
    err => ctx.log.warn({ err }, 'CI observation interrupted')
  );
}

/** Backfill the project panel. A failure must not replace a fresh result.
 * @param {Context} ctx - Daemon
 * @param {Watch} watch - Target
 * @param {{host:CiHost,next:Snapshot,workflows:string[]}} options - Read-only adapter, main observation and selection */
async function backfill(ctx, watch, { host, next, workflows }) {
  if (!next.branch) {
    return;
  }
  let recent;
  try {
    recent = await host.history(next.branch, workflows);
  } catch (error) {
    report(ctx, watch, detailOf(error), 'Could not read the CI history');
    return;
  }
  const current = next.history ?? [];
  const combined = [
    ...current.filter(r => r.sha === next.current?.sha),
    ...recent,
    ...current,
  ];
  const unique = combined.filter(
    (run, i) =>
      combined.findIndex(r => r.id === run.id && r.kind === run.kind) === i
  );
  next.history = unique
    .toSorted((a, b) => (b.start ?? 0) - (a.start ?? 0))
    .slice(0, 10);
}

/** @param {Snapshot} previous - Last successful read
 * @param {boolean} expired - Run deadline passed
 * @returns {boolean} True when polling can end without missing a retryable gap.
 */
function stopped(previous, expired) {
  return (
    !incomplete(previous) &&
    (expired ||
      (!previous.problem && !active(previous) && !registering(previous)))
  );
}
