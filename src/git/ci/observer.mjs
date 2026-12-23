import { every } from '#core/schedule.mjs';
import { settingsFor, fingerprint, stale } from '#services/ci.mjs';

import { canAskAgain } from '../http.mjs';
import { accessHint, Limited, reasonOf } from './client.mjs';
import { github, Unread } from './github.mjs';

/** @import {Project} from '#services/types.d.ts' */
/** @import {CiHost,Context,Result,Watch,Snapshot} from './types.d.ts' */

const deadline = 7200000;
const discover = 300000;
const registration = 600000;
/** Failures in a row before nobody should wait for the next try. */
const lasting = 3;

/** @param {number} retries - Failures in a row
 * @returns {number} Pause before the next read */
const backoff = retries =>
  Math.min(discover * 2 ** (Math.min(retries, 5) - 1), 3600000);

const partHint =
  'Grant the project’s GitHub account read access to Actions and Checks, or choose the workflows to watch, then refresh CI.';

/** @param {unknown} error - Failed read
 * @returns {string} What was asked and what came back */
const detailOf = error =>
  error instanceof Unread ? error.message : reasonOf(error);

/** @param {Context} ctx - Daemon
 * @param {Watch} w - Target
 * @param {string} reason - What failed
 * @param {string} [message] - Which work it stopped */
const report = (ctx, w, reason, message = 'Could not read CI from GitHub') =>
  ctx.log?.warn(
    { projectId: w.project, commit: w.target || undefined, reason },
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
 * @param {Snapshot} s - Current observation */
const incomplete = s => s.current?.gap?.denied === false;

/** @param {Snapshot} s - Current observation */
const active = s =>
  s.current?.state === 'queued' || s.current?.state === 'running';

/** GitHub can register the runs of a new branch tip after the first read.
 * @param {Snapshot} s - Current observation */
const registering = ({ branch, current, observedAt, started }) =>
  branch !== undefined &&
  current?.state === 'none' &&
  observedAt !== undefined &&
  started !== undefined &&
  observedAt - started < registration;

/** @param {Snapshot} old - Matching history
 * @param {number} now - Clock */
const overdue = ({ current, started }, now) =>
  current !== undefined && started !== undefined && now - started >= deadline;

/** Keep what was read, count the tries and say what happens next.
 * @param {Snapshot} old - Matching history
 * @param {Result} result - Observed commit
 * @param {boolean} same - The same commit as before
 * @returns {Pick<Snapshot,'current'|'retries'>} What changes */
function withGap(old, result, same) {
  const { gap } = result;
  if (!gap) {
    return { current: result, retries: undefined };
  }
  const retries = (same && old.current?.gap ? (old.retries ?? 0) : 0) + 1;
  const what = gap.denied ? partHint : nextStep(retries);
  const text = `${gap.text} ${what}`;
  return { current: { ...result, gap: { ...gap, text } }, retries };
}

/** @param {CiHost} host - Read-only adapter
 * @param {Watch} w - Due target
 * @param {Project} p - Current project
 * @returns {Promise<{sha:string,branch?:string}>} Commit to read */
async function tipOf(host, w, p) {
  if (w.target) {
    return { sha: w.target };
  }
  const tip = await host.head(p.defaultBranch);
  return tip;
}

/** @param {Context} ctx - Daemon
 * @param {Project} p - Current project
 * @param {Watch} w - Due target
 * @param {{old:Snapshot,workflows:string[]}} options - Matching history and selection */
async function observe(ctx, p, w, { old, workflows }) {
  const { ci } = ctx.services;
  const now = ctx.host.now();
  const expired = overdue(old, now);
  if (w.target && expired) {
    await ci.save(w, old, null);
    return;
  }
  const host = await github(ctx, p);
  const tip = await tipOf(host, w, p);
  const same = tip.sha === old.current?.sha && old.branch === tip.branch;
  if (w.due !== 0 && same && stopped(old, expired)) {
    await ci.save(w, old, w.target ? null : now + discover);
    return;
  }
  const result = await host.result(tip.sha, workflows);
  const { next, due } = advance(w, old, result, {
    now: ctx.host.now(),
    same,
    tip,
  });
  if (next.current?.gap) {
    report(ctx, w, next.current.gap.text);
  } else if (!same || w.due === 0 || old.current?.gap) {
    await backfill(ctx, w, { host, next, workflows });
  }
  await ci.save(w, next, due, next.current);
}

/** @param {Watch} w - Due target
 * @param {Snapshot} old - Matching history
 * @param {Result} result - Observed commit
 * @param {{now:number,same:boolean,tip:{sha:string,branch?:string}}} timing - Branch and clock */
function advance(w, old, result, { now, same, tip }) {
  const previous =
    old.branch === tip.branch
      ? old
      : { source: old.source, config: old.config };
  const next = {
    ...(w.target
      ? { ...old, problem: undefined }
      : transition(previous, result, now)),
    ...withGap(old, result, same),
    branch: tip.branch,
  };
  const started = same ? old.started : undefined;
  next.started = started ?? now;
  next.polls = started !== undefined ? (old.polls ?? 0) + 1 : 0;
  const delay = [15000, 60000][next.polls] ?? discover;
  const idle = w.target ? null : now + discover;
  const end = next.started + deadline;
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
  retries < lasting
    ? 'Retrying automatically.'
    : 'Check the project’s GitHub account, then refresh CI.';

/** Say what failed.
 * @param {unknown} error - Failed read
 * @param {number} retries - Failures in a row
 * @returns {string} Reason for the project page */
function problemOf(error, retries) {
  if (error instanceof Limited) {
    return `${LIMITED} Retrying automatically.`;
  }
  if (error instanceof Unread && error.denied) {
    return accessHint;
  }
  const passing = canAskAgain(error instanceof Unread ? error.cause : error);
  return `Could not read CI from GitHub. ${detailOf(error)} ${nextStep(passing ? retries : lasting)}`;
}

/** @param {Context} ctx - Daemon
 * @param {Watch} w - Due target */
async function processWatch(ctx, w) {
  const { ci, projects } = ctx.services;
  const p = await projects.get(w.project);
  const settings = settingsFor(p);
  if (!settings?.observe) {
    await ci.save(w, {}, null);
    return;
  }
  const config = fingerprint(p);
  const matching =
    w.snapshot.config === config ? w.snapshot : { source: p.source, config };
  const old =
    w.due === 0
      ? {
          ...matching,
          retries: undefined,
          started: undefined,
          polls: undefined,
        }
      : matching;
  try {
    await observe(ctx, p, w, { old, workflows: settings.workflows });
  } catch (error) {
    const now = ctx.host.now();
    const limited = error instanceof Limited;
    const retries = failuresInRow(old, limited);
    const problem = problemOf(error, retries);
    report(ctx, w, detailOf(error));
    const failed = w.target ? { ...old, problem } : stale(matching, problem);
    if (problem === accessHint) {
      await ci.save(w, failed, null);
      return;
    }
    const next = now + backoff(retries);
    const due = limited ? Math.max(error.until, retries > 1 ? next : 0) : next;
    await ci.save(w, { ...failed, retries }, due);
  }
}

/** Enroll existing and newly imported GitHub repositories. A daemon that just
 * started asks again at once: an update can be what a failed read needed.
 * @param {Context} ctx - Daemon
 * @param {boolean} started - First pass of this daemon */
async function seed({ services }, started) {
  const projects = await services.projects.list();
  const mains = await services.ci.mains();
  for (const p of projects) {
    const saved = mains.get(p.id);
    if (
      settingsFor(p)?.observe &&
      (saved?.config !== fingerprint(p) ||
        (saved.problem && (started || saved.current)) ||
        (started && saved.current?.gap))
    ) {
      await services.ci.schedule(p.id);
    }
  }
}

/** @param {Context} ctx - Daemon
 * @param {boolean} [scan] - Discover projects
 * @param {boolean} [started] - First pass of this daemon */
export async function poll(ctx, scan = false, started = false) {
  if (scan) {
    await seed(ctx, started);
  }
  const work = await ctx.services.ci.due();
  for (const w of work) {
    // One project that cannot be saved must not keep the others waiting.
    try {
      await processWatch(ctx, w);
    } catch (error) {
      report(ctx, w, reasonOf(error), 'Could not observe CI');
    }
  }
}

/** @param {Context & Pick<import('#src/types.d.ts').ModuleContext,'log'|'isLeader'>} ctx - Leader */
export function startObserver(ctx) {
  let next = 0;
  return every(
    5000,
    async () => {
      if (!ctx.isLeader()) {
        return;
      }
      const now = ctx.host.now();
      await poll(ctx, now >= next, next === 0);
      if (now >= next) {
        next = now + 60000;
      }
    },
    err => ctx.log.warn({ err }, 'CI observation interrupted')
  );
}

/** Backfill the project panel. A failure must not replace a fresh result.
 * @param {Context} ctx - Daemon
 * @param {Watch} w - Target
 * @param {{host:CiHost,next:Snapshot,workflows:string[]}} options - Read-only adapter, main observation and selection */
async function backfill(ctx, w, { host, next, workflows }) {
  if (!next.branch) {
    return;
  }
  let recent;
  try {
    recent = await host.history(next.branch, workflows);
  } catch (error) {
    report(ctx, w, detailOf(error), 'Could not read the CI history');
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
 * @param {boolean} expired - Run deadline passed */
function stopped(previous, expired) {
  return (
    !incomplete(previous) &&
    (expired ||
      (!previous.problem && !active(previous) && !registering(previous)))
  );
}
