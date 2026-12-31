import { ciReady } from './standing-grant.mjs';

/** @import {ModuleContext} from '#src/types.d.ts' */
/** @import {Project} from '#services/types.d.ts' */
/** @import {Entry,Lane} from './types.d.ts' */

/** Track mandatory host CI independently of the checks tied to a grant.
 * @param {ModuleContext} ctx - Leader
 * @param {Project} project - Pinned remote
 * @param {Lane} lane - Protected branch
 * @param {{entry:Entry,items:Entry[],outcome?:Parameters<typeof ciReady>[3]}} target - Tested tip and the queue entries it covers
 * @returns {Promise<boolean>} Whether the candidate still waits for host CI */
export async function holdRequiredCI(
  ctx,
  project,
  lane,
  { entry, items, outcome }
) {
  const { candidate = '' } = entry;
  const since = ctx.clock.now();
  let held = false;
  try {
    const ready = await ciReady(ctx, project, { lane, entry }, outcome);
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
