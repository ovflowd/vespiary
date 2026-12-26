import { VespiaryError, isVespiaryError } from '#core/errors.mjs';

import { needsReconciliation, resetEntry } from './edit-entry.mjs';
import { laneFor } from './policy.mjs';
import { group } from './summary.mjs';

/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { Lane, Entry } from './types.d.ts' */

const restarted =
  'The queue settings changed, so the checks and the approval start over';

/** Someone changed the settings while a step ran under the old ones. */
export class SettingsChanged extends VespiaryError {
  /** Invalidate work that began under the previous queue settings. */
  constructor() {
    super('E_CONFLICT', restarted);
  }
}

/** One push carries a whole batch, but only its leader has the marker.
 * @param {Lane} lane - Queue
 * @returns {Set<Entry>} Work whose push may be under way or ended unseen. Only the remote can tell */
export function pushed({ entries }) {
  const open = entries.filter(e => e.inFlight || needsReconciliation(e));
  const ids = new Set(open.map(e => e.id));

  return new Set(entries.filter(e => ids.has(e.id) || ids.has(e.leader ?? '')));
}

/** @param {Entry} e - Work with a candidate, checks or an approval
 * @returns {Entry} The same work without them */
export const restart = e => ({
  ...resetEntry(e),
  history: [...(e.history ?? []), restarted].slice(-20),
});

/** The queue outlives a change of its settings. What the old ones allowed does
 * not: no approval, grant, check result or candidate from before counts.
 * @param {Lane} lane - Stored queue
 * @param {string} terms - Digest of the current settings
 * @returns {Lane} The same queue if they did not change */
export function underTerms(lane, terms) {
  if (lane.terms === terms) {
    return lane;
  }
  const busy = pushed(lane);

  return {
    ...lane,
    terms,
    grant: undefined,
    entries: lane.entries.map(e =>
      e.state === 'waiting' ||
      busy.has(e) ||
      ['Failed', 'Retired'].includes(group(e))
        ? e
        : restart(e)
    ),
  };
}

/** @param {ModuleContext} ctx - Leader
 * @param {Lane} lane - Queue as this pass read it
 * @returns {Promise<boolean>} Whether other settings apply by now, or none */
export async function settingsChanged(ctx, lane) {
  try {
    const project = await ctx.services.projects.get(lane.project);
    const { key, terms } = await laneFor(ctx, project, lane.base);

    return key !== lane.key || terms !== lane.terms;
  } catch (error) {
    if (!isVespiaryError(error)) {
      throw error;
    }
    return true;
  }
}
