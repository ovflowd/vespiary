import { conflict } from '#core/errors.mjs';
import { cutText } from '#core/text.mjs';
import { FULL_DISK } from '#executor/failure-kind.mjs';

import {
  forPerson,
  lostWork,
  passing,
  signerFailed,
} from './failure-cause.mjs';

/** @import {ModuleContext} from '#src/types.d.ts' */
/** @import {FailureKind,Job} from '#services/types.d.ts' */
/** What the job was to judge: the target, the change on it, or neither because
 * it only prepared the commit.
 * @typedef {'target'|'change'|'integration'} Part */
/** @typedef {FailureKind|'cancelled'|'held'} End */
/** `what` happened to the work, and what a person can do if it keeps happening.
 * @typedef {{what:string,next?:string}} Lost */
/** Nodes from before 0.3.0-rc.6 send only the text, and so does a job that made
 * its commit but could not publish it.
 * @type {[RegExp, FailureKind][]} */
const texts = [
  [
    /^(?:lease expired: node .*stopped heartbeating|.{1,200}? lost its connection)$/,
    'connection',
  ],
  [
    /^(?:the agent process died without writing a status|the process of this job ended without a result|it started before Vespiary was updated|its status\.json did not come from|the daemon stopped while the job was being prepared)/,
    'process',
  ],
  [/^memory pressure persisted/, 'pressure'],
  [/^ran out of memory/, 'memory'],
  [/^ran out of tasks/, 'tasks'],
  [/^timed out after \d+ min/, 'timeout'],
  [/^stalled: no output/, 'stalled'],
  [
    /^(?:Could not prepare the commit: )?Git cannot run in its sandbox/,
    'sandbox',
  ],
  [FULL_DISK, 'disk'],
  [/^git \S+ failed: (?:timed out after \d+ ms|terminated by SIG)/, 'git'],
  [/^(?:the setup command failed|setup command (?:failed|timed out))/, 'setup'],
];

/** @param {string|null|undefined} text - Stored failure
 * @returns {string} The same on one line, short enough to go on after it */
const brief = text =>
  cutText((text ?? '').replaceAll(/\s+/g, ' ').trim(), 300).replace(
    /[.\s]+$/,
    ''
  );

/** The job is gone and its commit is as good as before. `{at}` stands for the
 * node and `{text}` for the stored failure.
 * @type {Partial<Record<End,Lost>>} */
const lost = {
  process: {
    what: 'The process of the job{at} ended without a result',
    next: 'The node may have restarted or run out of memory. Check it',
  },
  pressure: {
    what: 'The job was stopped because memory{at} stayed short',
    next: 'Run fewer jobs there at a time',
  },
  disk: { what: 'The disk{at} is full', next: 'Free up space there' },
  sandbox: {
    what: 'Git cannot run in its sandbox{at}',
    next: 'Follow the alert of that node',
  },
  git: {
    what: 'A Git command{at} did not finish: {text}',
    next: 'Check the node',
  },
  stalled: {
    what: 'The job{at} was stopped because it wrote nothing and computed nothing',
    next: 'Read its log for what it waited for',
  },
  start: { what: 'The job could not start{at}: {text}', next: 'Fix that' },
};

/** Another try would end the same way, and so would a fix. `{part}` stands for
 * what the job did.
 * @type {Partial<Record<End,string>>} */
const stuck = {
  refused: 'The job cannot run{at}: {text}. Fix that, then retry',
  memory:
    '{part} ran out of memory{at}. Give jobs more memory there, then retry',
  tasks:
    '{part} started more processes{at} than a job may have. Raise that limit, then retry',
  timeout:
    '{part} took longer than a job may run. Raise the time limit per job, then retry',
  setup: 'Jobs cannot start on the target: {text}. Fix it there, then retry',
  cancelled: 'Somebody cancelled the job. Retry to start it again',
  held: 'Somebody put the job on hold. Retry to start another one',
};

/** The change itself is at fault for each of its limits.
 * @type {Partial<Record<Part,string>>} */
const subjects = {
  target: 'The checks of the target',
  integration: 'The integration',
};

/** @param {string} words - Sentence with places to fill
 * @param {{node?:string,text?:string|null,part?:Part}} facts - Name of the node, stored failure and what the job did
 * @returns {string} The sentence */
const fill = (words, { node, text, part }) =>
  words
    .replace('{at}', () => (node ? ` on ${node}` : ''))
    .replace('{part}', (part && subjects[part]) ?? 'The job')
    .replace('{text}', () => brief(text));

/** @param {End|undefined} end - What ended a job
 * @param {{node?:string,text?:string|null}} facts - Name of the node and stored failure
 * @returns {Lost|undefined} What happened, if the work was lost */
function lossOf(end, { node, text }) {
  if (end === 'connection') {
    // Up to 0.3.0-rc.5 the text named the node by its id.
    const name = /^(.{1,200}?) lost its connection$/.exec(text ?? '')?.[1];
    return { what: `${name ?? node ?? 'A node'} lost its connection` };
  }
  const words = end && lost[end];
  return words && { what: fill(words.what, { node, text }), next: words.next };
}

/** @typedef {{state:string,error?:string|null,pushError?:string|null,failureKind?:FailureKind,parkReason?:string}} Ended */
/** @param {Ended} job - Finished job
 * @returns {End|undefined} What ended it, unless that was its own work */
function endOf({ state, error, pushError, failureKind, parkReason }) {
  if (state === 'cancelled') {
    return 'cancelled';
  }
  if (state === 'parked' && parkReason === 'held') {
    return 'held';
  }
  if (state === 'parked' && parkReason === 'target') {
    return 'refused';
  }
  if (error && failureKind) {
    return failureKind;
  }
  const text = error ?? pushError ?? '';
  return texts.find(([pattern]) => pattern.test(text))?.[1];
}

/** @param {Ended} job - Finished job
 * @param {string} [node] - Name of its node
 * @returns {string|undefined} What happened, if the job was lost and says nothing about its work */
export const lostJob = (job, node) =>
  job.state === 'succeeded'
    ? undefined
    : lossOf(endOf(job), { node, text: job.error })?.what;

/** @param {ModuleContext} ctx - Leader
 * @param {Pick<Job,'leaseNode'>} job - Finished job
 * @returns {Promise<string|undefined>} Name of the node it ran on */
export async function nodeOf(ctx, { leaseNode }) {
  if (!leaseNode) {
    return;
  }
  const node = await ctx.services.nodes.get(leaseNode).catch(() => null);
  return node?.name;
}

/** The change is at fault for these, once the target passed.
 * @type {Set<End|undefined>} */
const itsOwn = new Set(['setup', 'timeout', 'memory', 'tasks']);
/** A Git host can be behind these.
 * @type {Set<End|undefined>} */
const reachesHost = new Set(['start', 'git', 'setup']);

/** Stop here if a job ended for a reason that says nothing about the change.
 * Lost work gets another try, and the rest needs a person.
 * @param {ModuleContext} ctx - Leader
 * @param {Job} job - Finished job of the queue
 * @param {Part} part - What it was to judge */
export async function assertJudged(ctx, job, part) {
  const { metadata } = job;
  const end = endOf({ ...job, parkReason: metadata.parkReason });
  // Generators run on the change too.
  const own = part === 'change' || Boolean(metadata.generateFrom);
  const text = job.error ?? job.pushError ?? '';
  if (!end || (own && itsOwn.has(end)) || signerFailed(text)) {
    return;
  }
  if (reachesHost.has(end) && passing(text)) {
    throw conflict(text);
  }
  const node = await nodeOf(ctx, job);
  const loss = lossOf(end, { node, text });
  if (loss) {
    throw lostWork(loss);
  }
  throw forPerson(fill(stuck[end] ?? '{text}', { node, text, part }), {
    beyondBatch: true,
  });
}

/** The job says that it succeeded, but not with what.
 * @param {ModuleContext} ctx - Leader
 * @param {Job} job - Finished checks
 * @returns {Promise<Error>} The error to throw */
export async function withoutReport(ctx, job) {
  const node = await nodeOf(ctx, job);
  return lostWork({
    what: fill('The checks{at} reported no result', { node }),
    next: 'Check the node',
  });
}
