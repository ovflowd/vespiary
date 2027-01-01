/** Apart from `ci-cause.mjs`, which would close an import cycle with the queue's
 * commands. */

import { isVespiaryError } from '#core/errors.mjs';
import { CI_REPAIR } from '#services/ci-repair-limits.mjs';

/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { Lane } from './merge.mjs' */

/** @param {Lane} lane - Queue
 * @returns {Set<string>} The jobs whose answer an entry still waits for */
const awaited = lane =>
  new Set(
    lane.entries.flatMap(({ state, fix, ciCause }) =>
      state === 'failed' && !fix && !ciCause?.verdict && ciCause?.job
        ? [ciCause.job]
        : []
    )
  );

/** A look for an entry that a person removed, retried or gave a fix would still
 * run and spend.
 * @param {ModuleContext} ctx - Leader
 * @param {Lane} old - Queue before their command
 * @param {Lane} lane - As saved */
export async function dropLooks(ctx, old, lane) {
  for (const job of awaited(old).difference(awaited(lane))) {
    try {
      await ctx.services.queue.cancel(job, {
        by: CI_REPAIR,
        reason: 'Its queue entry no longer waits for the answer',
      });
    } catch (error) {
      // It may have ended or been deleted meanwhile.
      if (!isVespiaryError(error)) {
        throw error;
      }
    }
  }
}
