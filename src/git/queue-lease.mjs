import { randomUUID } from 'node:crypto';

import { conflict } from '#core/errors.mjs';

import { digest } from './queue-policy.mjs';
/** @import {ModuleContext} from '#src/types.d.ts' */
/** @param {string} source - Project remote
 * @param {string} base - Protected branch */
export const leaseKey = (source, base) => `base:${digest(source)}:${base}`;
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
  const lease = { id: randomUUID(), until: now + 600000 };
  const won = await kv.compareAndSet(ns, key, old, lease);
  if (!won) {
    return;
  }
  try {
    await work(lease.id);
  } finally {
    await kv.compareAndSet(ns, key, lease, undefined);
  }
}
