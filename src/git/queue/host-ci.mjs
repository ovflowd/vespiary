import { conflict } from '#core/errors.mjs';

import { qualifiedBranchName } from '../branches/work-target.mjs';
import { requiredCheckReader } from '../required-reader.mjs';
import { policyFor } from './policy.mjs';

/** @import {ModuleContext} from '#src/types.d.ts' */
/** @import {Project} from '#services/types.d.ts' */
/** @import {Entry,Lane} from './types.d.ts' */

/** @param {ModuleContext} ctx - Leader
 * @param {Project} project - Pinned remote
 * @param {string} base - Protected branch
 * @returns {Promise<(sha: string, named?: boolean, selected?: string[]) => Promise<boolean>>}
 * The check reader scoped to the selected project and base.
 */
export const checkReader = (ctx, project, base) =>
  (ctx.requiredChecks ?? requiredCheckReader)(
    ctx,
    project,
    qualifiedBranchName(base)
  );

/** @param {ModuleContext} ctx - Leader
 * @param {Project} project - Pinned remote
 * @param {Lane} lane - Protected branch
 * @param {Entry} entry - Tested candidate
 * @returns {Promise<boolean>}
 * True only when the current candidate has the required positive checks.
 */
export async function ciReady(ctx, project, lane, entry) {
  const ready = await checkReader(ctx, project, lane.base);
  const policy = await policyFor(ctx, project);
  if (policy.pauseOnRedBase && entry.base) {
    try {
      const green = await ready(entry.base);
      if (!green) {
        return false;
      }
    } catch (error) {
      if (
        error instanceof Error &&
        error.message.includes('Required CI failed')
      ) {
        lane.paused = true;
        throw conflict(`Base ${error.message}`);
      }
      throw error;
    }
  }
  return ready(entry.candidate ?? '');
}

/** Track mandatory host CI independently of the checks tied to a grant.
 * @param {ModuleContext} ctx - Leader
 * @param {Project} project - Pinned remote
 * @param {Lane} lane - Protected branch
 * @param {{entry:Entry,items:Entry[]}} target - Tested tip and the queue entries it covers
 * @returns {Promise<boolean>} Whether the candidate still waits for host CI */
export async function holdRequiredCI(ctx, project, lane, { entry, items }) {
  const { candidate = '' } = entry;
  const since = ctx.clock.now();
  let held = false;
  try {
    const ready = await ciReady(ctx, project, lane, entry);
    held = !ready;
    return held;
  } finally {
    for (const item of items) {
      if (!held) {
        delete item.hostCiWait;
      } else if (item.hostCiWait?.candidate !== candidate) {
        item.hostCiWait = { candidate, since };
      }
    }
  }
}
