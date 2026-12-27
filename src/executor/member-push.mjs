import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

import { getTunnelHub } from '#cluster/tunnel/hub.mjs';
import { conflict, unavailable } from '#core/errors.mjs';
import { scrubText } from '#services/logs/redaction.mjs';

import { GIT_TIMEOUTS } from './constants.mjs';

/** @import {ModuleContext} from '#src/types.d.ts' */
/** @import {Job} from '#services/types.d.ts' */
const requests = 'git.saved-push';

/** @param {ModuleContext} ctx - Member
 * @param {string|null} node - Executor
 * @returns {boolean} Whether the clone is reachable here
 */
export const reachesClone = (ctx, node) =>
  node === ctx.nodeId || Boolean(node && getTunnelHub(ctx)?.connected(node));

/** @param {Job} job - Saved work
 * @returns {string} The exact attempt the administrator asked to publish
 */
export const attemptOf = job =>
  JSON.stringify([
    job.projectId,
    job.attempts,
    job.leaseNode,
    job.branch,
    job.metadata.commit,
    job.metadata.repositoryIdentity,
  ]);

/** Members share the store, not their tunnels. Only the member with access
 * to this clone can claim the request. No grant or Git data enters the store.
 * @param {ModuleContext} ctx - Receiving member
 * @param {Job} job - Authorized job
 * @returns {Promise<Job>} Updated job
 */
export async function askMember({ services: { kv, jobs } }, job) {
  const key = randomUUID();
  const until = Date.now() + 15000;
  await kv.set(requests, key, {
    id: job.id,
    node: job.leaseNode,
    attempt: attemptOf(job),
    until,
  });
  try {
    while (true) {
      await delay(250);
      const request = await kv.get(requests, key);
      if (request?.error) {
        throw conflict(request.error);
      }
      if (request?.done) {
        return jobs.get(job.id);
      }
      if (!request || Date.now() > request.until) {
        throw unavailable(
          `Node ${job.leaseNode} did not confirm publication. Check the job before retrying.`
        );
      }
    }
  } finally {
    await kv.delete(requests, key);
  }
}

/** Claim once. A request that outlives its caller expires without a replay.
 * @param {ModuleContext} ctx - Member with the clone or satellite tunnel
 * @param {(id:string,attempt:string)=>Promise<Job>} push - Locked publisher
 */
export async function takePushes(ctx, push) {
  const { kv } = ctx.services;
  const keys = await kv.keys(requests);
  for (const key of keys) {
    const request = await kv.get(requests, key);
    if (!request) {
      continue;
    }
    if (request.until < Date.now()) {
      await kv.compareAndSet(requests, key, request, undefined);
      continue;
    }
    if (request.taken || !reachesClone(ctx, request.node)) {
      continue;
    }
    const taken = {
      ...request,
      taken: true,
      until: Date.now() + GIT_TIMEOUTS.push * 3,
    };
    const won = await kv.compareAndSet(requests, key, request, taken);
    if (!won) {
      continue;
    }
    let error;
    try {
      await push(request.id, request.attempt);
    } catch (cause) {
      error = scrubText(String(cause), 1000);
    }
    await kv.compareAndSet(requests, key, taken, {
      ...taken,
      done: true,
      error,
    });
  }
}
