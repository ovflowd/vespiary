import { every } from '#core/schedule.mjs';
import { settingsFor, fingerprint, stale } from '#services/ci.mjs';

import { accessHint, Limited, MissingAccess } from './client.mjs';
import { github } from './github.mjs';

/** @import {Project} from '#services/types.d.ts' */
/** @import {Context,Result,Watch,Snapshot} from './types.d.ts' */

const deadline = 7200000;
const discover = 300000;
const registration = 600000;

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

/** @param {Context} ctx - Daemon
 * @param {Project} p - Current project
 * @param {Watch} w - Due target
 * @param {{old:Snapshot,workflows:string[]}} options - Matching history and selection */
async function observe(ctx, p, w, { old, workflows }) {
  const { ci } = ctx.services;
  const now = ctx.host.now();
  const expired =
    old.current !== undefined &&
    old.started !== undefined &&
    now - old.started >= deadline;
  if (w.target && expired) {
    await ci.save(w, old, null);
    return;
  }
  const host = await github(ctx, p);
  let tip;
  if (w.target) {
    tip = { sha: w.target, branch: undefined };
  } else {
    tip = await host.head(p.defaultBranch);
  }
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
  if (!same || w.due === 0) {
    await backfill(host, next, workflows);
  }
  await ci.save(w, next, due, result);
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
  const next = w.target
    ? { ...old, current: result, problem: undefined, retries: undefined }
    : transition(previous, result, now);
  next.branch = tip.branch;
  const started = same ? old.started : undefined;
  next.started = started ?? now;
  next.polls = started !== undefined ? (old.polls ?? 0) + 1 : 0;
  const delay = [15000, 60000][next.polls] ?? discover;
  const idle = w.target ? null : now + discover;
  const due =
    active(next) || registering(next)
      ? Math.min(next.started + deadline, now + delay)
      : idle;
  return { next, due };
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
    const denied = error instanceof MissingAccess;
    const limited = error instanceof Limited;
    const problem = limited
      ? 'GitHub rate limited CI. Retrying automatically.'
      : 'Could not read CI from GitHub. Retrying automatically.';
    const failed = w.target
      ? { ...old, problem }
      : stale(matching, denied ? accessHint : problem);
    if (denied) {
      await ci.save(w, failed, null);
      return;
    }
    const retries =
      old.problem === problem ? Math.min((old.retries ?? 0) + 1, 5) : 1;
    const delay = Math.min(discover * 2 ** (retries - 1), 3600000);
    const due = limited
      ? Math.max(error.until, retries > 1 ? now + delay : 0)
      : now + delay;
    await ci.save(w, { ...failed, retries }, due);
  }
}

/** Enroll existing and newly imported GitHub repositories.
 * @param {Context} ctx - Daemon */
async function seed({ services }) {
  const projects = await services.projects.list();
  const mains = await services.ci.mains();
  for (const p of projects) {
    const saved = mains.get(p.id);
    if (
      settingsFor(p)?.observe &&
      (saved?.config !== fingerprint(p) || (saved.problem && saved.current))
    ) {
      await services.ci.schedule(p.id);
    }
  }
}

/** @param {Context} ctx - Daemon
 * @param {boolean} [scan] - Discover projects */
export async function poll(ctx, scan = false) {
  if (scan) {
    await seed(ctx);
  }
  const work = await ctx.services.ci.due();
  for (const w of work) {
    await processWatch(ctx, w);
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
      await poll(ctx, now >= next);
      if (now >= next) {
        next = now + 60000;
      }
    },
    () => ctx.log.warn('CI observation interrupted')
  );
}

/** Backfill the project panel without delaying or replacing a fresh result
 * if the history endpoint is unavailable.
 * @param {import('./types.d.ts').CiHost} host - Read-only adapter
 * @param {Snapshot} next - Main observation
 * @param {string[]} workflows - Selection */
async function backfill(host, next, workflows) {
  if (!next.branch) {
    return;
  }
  const recent = await host.history(next.branch, workflows).catch(() => []);
  if (!recent.length) {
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
    expired ||
    (!previous.problem && !active(previous) && !registering(previous))
  );
}
