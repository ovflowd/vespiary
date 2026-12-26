import { randomUUID } from 'node:crypto';

import { conflict } from '#core/errors.mjs';

import { digest } from './policy.mjs';
/** @import {ModuleContext} from '#src/types.d.ts' */
/** @param {string} source - Project remote
 * @param {string} base - Protected branch
 * @returns {string} A lease key scoped to one source repository and base branch.
 */
export const leaseKey = (source, base) => `base:${digest(source)}:${base}`;
/** Each entry has at most one integration worker.
 * @param {string} source - Project remote
 * @param {string} base - Protected branch
 * @param {string} id - Queue entry
 * @returns {string} A worker lease key scoped to this entry within its lane.
 */
export const trainKey = (source, base, id) => `${leaseKey(source, base)}:${id}`;
/** @param {ModuleContext} ctx - Leader
 * @param {string} key - Base lease key
 * @param {string|undefined} id - Attempt recorded before sending the write */
export async function assertLease(ctx, key, id) {
  const lease = await ctx.services.kv.get('merge.leases', key);
  if (!id || lease?.id !== id || lease.until <= ctx.clock.now() + 120000) {
    throw conflict('Landing lease lost or expiring');
  }
}
/** @param {ModuleContext} ctx - Leader
 * @param {string} key - Lease scope
 * @param {(id:string)=>Promise<void>} work - One pass */
export async function leased(ctx, key, work) {
  const { kv } = ctx.services;
  const ns = 'merge.leases';
  const old = await kv.get(ns, key);
  const now = ctx.clock.now();
  if (old?.until > now) {
    return;
  }
  let lease = {
    id: randomUUID(),
    owner: ctx.nodeId,
    started: now,
    heartbeat: now,
    until: now + 600000,
  };
  const won = await kv.compareAndSet(ns, key, old, lease);
  if (!won) {
    return;
  }
  // Wait for an outstanding renewal before releasing the exact CAS value.
  let pending = Promise.resolve();
  /** @param {Promise<void>} previous - Serialize concurrent heartbeats */
  async function renew(previous) {
    await previous;
    try {
      const heartbeat = ctx.clock.now();
      if (heartbeat >= lease.until) {
        return;
      }
      const updated = { ...lease, heartbeat, until: heartbeat + 600000 };
      const held = await kv.compareAndSet(ns, key, lease, updated);
      if (held) {
        lease = updated;
      }
    } catch (err) {
      ctx.log.warn({ err }, 'Could not renew landing lease');
    }
  }
  const timer = setInterval(() => {
    pending = renew(pending);
  }, 60000);
  try {
    await work(lease.id);
  } finally {
    clearInterval(timer);
    await pending;
    await kv.compareAndSet(ns, key, lease, undefined);
  }
}
