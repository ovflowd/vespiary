import { DAY_MS } from '#core/constants.mjs';
import { ownJobCapacity } from '#executor/capacity.mjs';

import { placeCandidate, unplaced } from './candidate-placement.mjs';
/** @import { Plan } from './candidate-history.mjs' */
/** @import { Found, Signed } from './candidate-placement.mjs' */
/** @import {Job, NodeInfo} from '#services/types.d.ts' */
/** @import {ModuleContext} from '#src/types.d.ts' */
/** A plan and how far the signatures for it got. `below` is the commit that
 * the last signature made: without it no later commit is signed.
 * `train` names the one job the entry waits for.
 * @typedef {Plan & {entry:string,target:string,train:string,next:number,below?:string}} Lending */
/** What the queue keeps of a candidate job that any node may take.
 * @typedef {{plan?:Plan,answers?:string[]}} Queued */

export const LENDING = 'git.lent';
/** Why a node got no signature for a job. */
export const REFUSED = 'git.lent.refused';
/** What the entry of such a job says before the reason. */
const AGAIN =
  'Another node got no signature for this candidate, which is built again on the node with the key.';
/** The repair answers the queue gave a job that any node may take. */
const ANSWERS = 'git.lent.answers';

/** Why this node takes no jobs, if it takes none.
 * @param {ModuleContext} ctx - Leader
 * @param {NodeInfo} [own] - Its row
 * @returns {Promise<string|undefined>} The reason, for the owner */
async function idle(ctx, own) {
  if (own?.draining) {
    return 'it is drained';
  }
  const { limit } = await ownJobCapacity(ctx);
  return limit === 0 ? 'its job limit is 0' : undefined;
}

/** Queues a job that regenerates files, whose commits nobody can plan. It runs
 * commands of the repository, so a node that takes no jobs does not build it:
 * the entry fails now instead of waiting for a job that never starts.
 * @param {ModuleContext} ctx - Leader
 * @param {Signed} policy - Settings of the queue
 * @param {Parameters<ModuleContext['services']['queue']['enqueue']>[0] & {project:string}} input - The job
 * @param {Pick<Found,'lead'|'target'>} conflicted - The conflict whose files it regenerates
 * @returns {Promise<Job>} The queued job */
export async function enqueueUnplanned(ctx, policy, input, conflicted) {
  const source = { projectId: input.project };
  const found = { ...conflicted, generated: true };
  const place = await placeCandidate(ctx, source, policy, found);
  const { nodeAffinity, own } = place;
  if (nodeAffinity) {
    const why = await idle(ctx, own);
    if (why) {
      const node = own?.name ?? nodeAffinity;
      const state = `it takes no jobs (${why})`;
      throw unplaced(node, { state, remedy: 'let it take jobs' }, found);
    }
  }
  return ctx.services.queue.enqueue(
    { ...input, nodeAffinity },
    { by: 'merge-queue' }
  );
}

/** Keeps what the queue gave a candidate job that any node may take, so that
 * nothing the node reports later is taken for it.
 * @param {ModuleContext} ctx - Leader
 * @param {Job} job - The queued job
 * @param {Queued} given - Its commits, if the queue knows them, and its repair answers
 * @param {Pick<Lending,'entry'|'target'|'train'>} queue - Entry, branch and worker slot the candidate is for */
export async function recordCandidate(ctx, job, { plan, answers }, queue) {
  const { kv } = ctx.services;
  if (job.nodeAffinity) {
    return;
  }
  if (answers) {
    await kv.set(ANSWERS, job.id, answers);
  }
  if (!plan) {
    return;
  }
  const old = ctx.clock.now() - 7 * DAY_MS;
  for (const namespace of [LENDING, REFUSED, ANSWERS]) {
    await kv.prune(namespace, old);
  }
  /** @type {Lending} */
  const lending = { ...plan, ...queue, next: 0 };
  await kv.set(LENDING, job.id, lending);
}

/** A node that got no signature from this node, or lost one on the way, leaves
 * no candidate. The same step then runs here.
 * @param {ModuleContext} ctx - Leader
 * @param {Job} job - Ended candidate job
 * @returns {Promise<{answers?:string[],why:string}|undefined>} What the queue gave the job and what its entry says about it, if it has to run again here */
export async function refusedLending(ctx, job) {
  const { kv } = ctx.services;
  if (
    job.nodeAffinity ||
    (job.state === 'succeeded' && !job.metadata.gitError)
  ) {
    return;
  }
  const refused = await kv.get(REFUSED, job.id);
  /** @type {Lending|undefined} */
  const lending = await kv.get(LENDING, job.id);
  if (!refused && !lending?.next) {
    return;
  }
  const answers = await kv.get(ANSWERS, job.id);
  const why = refused
    ? `This node's signer refused it: ${refused}`
    : 'A signature of this node did not arrive there';
  return { answers, why: `${AGAIN} ${why}` };
}
