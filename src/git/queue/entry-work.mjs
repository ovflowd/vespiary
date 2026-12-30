import { WORK_TRIES } from '#services/constants.mjs';

import { leaderOf } from './batch.mjs';
import { group } from './summary.mjs';
import { lostJob, nodeOf } from './unjudged.mjs';

/** @import { FailureKind, Job } from '#services/types.d.ts' */
/** @import {ModuleContext} from '#src/types.d.ts' */
/** @import {Entry,Lane} from './merge.mjs' */
/** @import {Policy} from './retry.mjs' */
/** `node` is the name of its node, `outcome` what a finished fix left, and `step`
 * what it needs from a person.
 * @typedef {{state:string,startedAt:number|null,error:string|null,failureKind?:FailureKind,node?:string,parkReason?:string,outcome?:string,step?:string}} Worker */
/** @typedef {'fix'|'fixReview'|'repair'|'repairReview'|'conflict'|'integration'|'checks'} Kind */
/** @typedef {{kind:Kind,ids:string[]}} Task */
/** `text` says what the job is and how far it got, `failed` whether that is bad
 * news, `since` when it started if it runs, and `note` what happened to it or
 * what to do.
 * @typedef {{kind:Kind,job:string,state:string,text:string,failed:boolean,since?:number,note?:string}} Work */
/** @typedef {{used:number,limit?:number}} Tries */

/** @param {Work|undefined} work - Job behind the entry
 * @returns {boolean} Whether it is still to run or running */
export const activeWork = work =>
  Boolean(work && ['queued', 'leased', 'running'].includes(work.state));

/** A failed entry somebody works on again is not failed for its readers. The
 * stored state stays, so it is failed again if the work ends without success.
 * @param {Entry} e - Stored entry
 * @param {{work?:Work}|undefined} effort - Jobs behind it
 * @returns {object} What to show instead */
export function asRepairing({ state, repair }, effort) {
  if (state !== 'failed' || !activeWork(effort?.work)) {
    return {};
  }
  return {
    state: 'repairing',
    category: 'Landing',
    status: 'In progress · repairing',
    unchanged: false,
    needsPerson: undefined,
    failedAt: undefined,
    ...(repair?.stage === 'parked' && {
      repair: { ...repair, stage: 'repairing' },
    }),
  };
}

/** @type {Record<Kind,string>} */
const names = {
  fix: 'Fix',
  fixReview: 'Fix review',
  repair: 'Repair',
  repairReview: 'Repair review',
  conflict: 'Conflict repair',
  integration: 'Integration',
  checks: 'Checks',
};

/** @param {Kind} kind - Part of the queue's work
 * @param {(string|undefined)[]} ids - Its jobs, the most telling one first
 * @returns {Task|undefined} The task, if any job of it exists */
const task = (kind, ...ids) => {
  const known = ids.filter(id => id !== undefined && id !== '');
  return known.length
    ? { kind, ids: /** @type {string[]} */ (known) }
    : undefined;
};

/** @param {Entry} e - Entry whose checks an agent repairs, or tried to
 * @returns {Task|undefined} The repair or its review */
const gateTask = ({ gate }) =>
  task('repairReview', gate?.review) ?? task('repair', gate?.job);

/** @param {Entry} e - Entry with a conflict
 * @returns {Task|undefined} The last worker on it */
const conflictTask = ({ repair }) =>
  task(
    repair?.review ? 'repairReview' : 'conflict',
    repair?.active ?? repair?.review ?? repair?.attempts.at(-1)?.id
  );

/** The members of a batch share the checks of its leader.
 * @param {Lane} lane - Current queue
 * @param {Entry} e - Queue entry
 * @returns {Task|undefined} Checks of the candidate, and of the target if it was tested */
const checkTask = (lane, e) =>
  task('checks', ...(leaderOf(lane, e).checks ?? []).toReversed());

/** The jobs behind an entry, also while nobody works on it any more.
 * @param {Lane} lane - Current queue
 * @param {Entry} e - Queue entry
 * @returns {Task|undefined} What works on it, or did so last */
export function taskOf(lane, e) {
  if (group(e) === 'Retired') {
    return;
  }
  switch (e.state) {
    case 'repairing':
      return gateTask(e);
    case 'rebasing':
      return e.repair?.active
        ? conflictTask(e)
        : task('integration', e.integration);
    case 'checking':
      return checkTask(lane, e);
    case 'failed':
      return (
        task('fix', e.fix) ??
        gateTask(e) ??
        checkTask(lane, e) ??
        conflictTask(e) ??
        task('integration', e.integration)
      );
    default:
  }
}

/** Every fix of an entry becomes an entry of its own, so the series tells how
 * often somebody tried already.
 * @param {Lane} lane - Current queue
 * @param {Entry} e - Queue entry
 * @returns {number} Fix jobs of this work */
export const fixesOf = (lane, e) =>
  lane.entries.filter(
    row => row.fix && (row === e || (e.series && row.series === e.series))
  ).length;

/** A failed check gets fewer tries than a conflict, which another model may
 * still solve.
 * @param {Entry} e - Failed entry
 * @param {Pick<Policy,'maxRepairAttempts'>} policy - Repair budget
 * @returns {number} Fix jobs the queue starts by itself for one change */
export const fixLimit = (e, policy) => {
  const limit = Math.max(1, policy.maxRepairAttempts);
  return e.checkFailed ? Math.min(WORK_TRIES, limit) : limit;
};

/** @param {number|undefined} used - Tries so far
 * @param {number|undefined} limit - Budget. A person may go beyond it
 * @returns {Tries|undefined} Both, if there was any */
const count = (used, limit) => {
  if (!used) {
    return;
  }
  return limit && used <= limit ? { used, limit } : { used };
};

/** @param {Lane} lane - Current queue
 * @param {Entry} e - Queue entry
 * @param {Pick<Policy,'maxRepairAttempts'>} policy - Repair budget
 * @returns {Tries|undefined} How often the queue tried, and how often it may */
export function triesOf(lane, e, policy) {
  if (group(e) === 'Retired') {
    return;
  }
  const { gate, repair } = e;
  if (e.state === 'failed') {
    const fixes = count(fixesOf(lane, e), fixLimit(e, policy));
    if (fixes) {
      return fixes;
    }
  }
  if (gate?.attempts && ['repairing', 'failed'].includes(e.state)) {
    return count(gate.attempts, gate.limit);
  }
  if (repair?.attempts.length) {
    return count(
      repair.attempts.filter(a => a.status !== 'recalled').length,
      Math.min(policy.maxRepairAttempts, repair.models.length)
    );
  }
  return count(e.attempt, e.limit);
}

/** @param {Worker} job - Job of the queue
 * @param {boolean} red - Whether the checks reported failures
 * @returns {string} How far it got */
function progress({ state, parkReason, outcome }, red) {
  switch (state) {
    case 'queued':
      return 'waiting for a node';
    case 'leased':
      return 'starting';
    case 'running':
      return 'running';
    case 'cancelled':
      return 'cancelled';
    case 'succeeded':
      return outcome ?? (red ? 'failed' : 'finished');
    default:
      return ['held', 'approval'].includes(parkReason ?? '')
        ? 'on hold'
        : 'failed';
  }
}

/** The entry itself can go on only after its fix failed or was cancelled. A
 * parked one still counts as the newer round of the work.
 * @param {Kind} kind - Part of the queue's work
 * @param {Worker} job - Its job
 * @returns {string|undefined} What a person can do about a fix that stopped */
function stepOf(kind, { state, step }) {
  if (step || !['fix', 'fixReview'].includes(kind)) {
    return step;
  }
  if (kind === 'fix' && ['failed', 'cancelled'].includes(state)) {
    return 'Run it again, or retry this entry.';
  }
  return ['failed', 'cancelled', 'parked'].includes(state)
    ? 'Open it and run it again.'
    : undefined;
}

/** @param {Kind} kind - Part of the queue's work
 * @param {Worker} job - Its job
 * @returns {string|undefined} What a person should know beside the state */
function noteOn(kind, job) {
  const lost = job.state === 'running' ? undefined : lostJob(job, job.node);
  const next = job.state === 'queued' ? 'Retrying.' : stepOf(kind, job);
  if (lost) {
    return [`${lost}.`, next].filter(Boolean).join(' ');
  }
  return job.state === 'queued' ? undefined : next;
}

/** @param {Entry} e - Queue entry
 * @param {Task} found - Its jobs
 * @param {Map<string,Worker>} workers - Stored jobs by id
 * @returns {Work|undefined} The job to look at, if its record still exists */
export function workOf(e, { kind, ids }, workers) {
  const known = ids.filter(id => workers.has(id));
  const id =
    known.find(key => workers.get(key)?.state === 'running') ??
    known.find(key =>
      ['queued', 'leased'].includes(String(workers.get(key)?.state))
    ) ??
    known[0];
  const job = workers.get(id);
  if (!job) {
    return;
  }
  const red =
    kind === 'checks' && Boolean(e.results?.some(result => result !== 'ok'));
  if (
    e.state === 'failed' &&
    job.state === 'succeeded' &&
    kind !== 'fix' &&
    !red
  ) {
    // It did its part, so the reason lies elsewhere.
    return;
  }
  const how = progress(job, red);
  return {
    kind,
    job: id,
    state: job.state,
    text: `${names[kind]} ${how}`,
    failed: how === 'failed' || job.step !== undefined,
    ...(job.state === 'running' &&
      job.startedAt !== null && { since: job.startedAt }),
    // The reason of the entry says already what happened to these.
    note:
      e.state === 'failed' && ['checks', 'integration'].includes(kind)
        ? undefined
        : noteOn(kind, job),
  };
}

/** @param {Job['metadata']} left - Result of a fix that succeeded
 * @param {unknown} verdict - Of its review
 * @returns {Pick<Worker,'outcome'|'step'>} How the row words it */
function outcomeOf({ pushed, commits }, verdict) {
  if (pushed !== true) {
    return {
      outcome: commits > 0 ? 'was not pushed' : 'made no change',
      step: 'Open it and run it again, or remove this entry.',
    };
  }
  return {
    outcome:
      verdict === 'APPROVED'
        ? 'approved, not in the queue yet'
        : 'finished, needs an approved review',
  };
}

/** A fix can go on in later rounds, each with a review of its own.
 * @param {ModuleContext} ctx - Daemon
 * @param {string} id - First fix of an entry
 * @returns {Promise<{task:Task,worker:Worker}>} The round or review to look at now */
async function currentFix(ctx, id) {
  const { jobs } = ctx.services;
  const fix = await jobs.get(id);
  const latest = await jobs.latestRound(fix);
  // If the fix failed, this is the work before it.
  const round = latest.id > id ? latest : fix;
  /** @type {Job|null} */
  let review = null;
  if (round.state === 'succeeded') {
    review = await jobs.latestReview(round.id);
  }
  const open = review?.state === 'succeeded' ? null : review;
  const shown = open ?? round;
  const { state, startedAt, error, failureKind, metadata } = shown;
  const node = await nodeOf(ctx, shown);
  return {
    task: { kind: open ? 'fixReview' : 'fix', ids: [shown.id] },
    worker: {
      state,
      startedAt,
      error,
      failureKind,
      node,
      parkReason: metadata.parkReason,
      ...(state === 'succeeded' &&
        outcomeOf(metadata, review?.metadata.verdict)),
    },
  };
}

/** The jobs that work on the entries of a queue and how often it tried.
 * @param {ModuleContext} ctx - Daemon
 * @param {Lane} lane - Current queue
 * @param {Pick<Policy,'maxRepairAttempts'>} policy - Its budgets
 * @returns {Promise<Map<string,{work?:Work,tries?:Tries}>>} By entry */
export async function effortsOf(ctx, lane, policy) {
  const tasks = new Map(lane.entries.map(e => [e.id, taskOf(lane, e)]));
  const ids = [...tasks.values()].flatMap(found => found?.ids ?? []);
  const workers = await ctx.services.jobs.mergeLabels([...new Set(ids)]);
  const efforts = new Map();
  for (const e of lane.entries) {
    let found = tasks.get(e.id);
    if (found?.kind === 'fix' && workers.has(found.ids[0])) {
      const { task: now, worker } = await currentFix(ctx, found.ids[0]);
      workers.set(now.ids[0], worker);
      found = now;
    }
    efforts.set(e.id, {
      work: found && workOf(e, found, workers),
      tries: triesOf(lane, e, policy),
    });
  }
  return efforts;
}
