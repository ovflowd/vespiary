import { control } from './merge.mjs';
import { policyFor } from './queue-policy.mjs';

/** @import {ModuleContext} from '#src/types.d.ts' */
/** @import {Project} from '#services/types.d.ts' */
/** @import {Lane,Entry} from './merge.mjs' */

/** @param {ModuleContext} ctx - Daemon
 * @param {Project} p - Git project
 * @param {Lane} lane - Current queue
 * @param {Entry} entry - Processed work */
export async function notify(ctx, p, lane, entry) {
  const policy = await policyFor(ctx, p);
  if (entry.state === 'failed' && entry.gate) {
    await ctx.services.requests.post({
      source: 'web',
      kind: 'approval',
      fromLabel: 'Merge queue',
      title: 'Review a failed check repair',
      options: ['Inspect and retry', 'Leave parked'],
      text: `${p.name} on ${lane.base} could not land ${entry.gate.of ?? entry.id}. ${entry.reason}. Inspect the check and repair jobs before retrying.`,
    });
    return;
  }
  if (entry.state === 'failed' && entry.repair) {
    await ctx.services.requests.post({
      source: 'web',
      kind: 'approval',
      fromLabel: 'Merge queue',
      title: 'Review a parked conflict repair',
      options: ['Inspect and retry', 'Leave parked'],
      text: `${p.name} on ${lane.base} could not integrate ${entry.id}. ${entry.reason}. Use View repair in the merge queue before retrying.`,
    });
    return;
  }
  if (
    entry.state === 'failed' &&
    entry.credentials !== 3 &&
    entry.cause !== 'superseded' &&
    !entry.fix &&
    (policy.queueFixOnFailure ||
      (entry.rebases &&
        entry.reason?.includes('Reviewed changes conflict with target')))
  ) {
    await control(
      ctx,
      { action: 'fix', id: entry.id, base: lane.base },
      'merge-queue',
      true
    );
  }
}
/** Report repairs that stopped only once the queue recorded it.
 * @param {ModuleContext} ctx - Daemon
 * @param {Project} p - Git project
 * @param {Lane} lane - Saved queue
 * @param {Entry[]} stopped - Entries without a usable repair */
export async function announce(ctx, p, lane, stopped) {
  for (const entry of stopped) {
    await notify(ctx, p, lane, entry);
  }
}
