import { fixLimit, fixesOf } from './entry-work.mjs';
import { control } from './merge.mjs';
import { policyFor } from './queue-policy.mjs';

/** @import {ModuleContext} from '#src/types.d.ts' */
/** @import {Project} from '#services/types.d.ts' */
/** @import {Lane,Entry} from './merge.mjs' */

/** A fix has to be able to change the outcome, and a change that breaks every
 * time must not keep starting jobs.
 * @param {ModuleContext} ctx - Daemon
 * @param {Project} p - Git project
 * @param {Lane} lane - Current queue
 * @param {Entry} entry - Processed work */
export async function notify(ctx, p, lane, entry) {
  const policy = await policyFor(ctx, p);
  // The alert already reports a stopped repair, and only an owner continues it.
  if (
    entry.gate ||
    entry.repair ||
    entry.needsPerson ||
    fixesOf(lane, entry) >= fixLimit(policy)
  ) {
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
