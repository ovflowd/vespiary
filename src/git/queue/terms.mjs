import { VespiaryError, isVespiaryError } from '#core/errors.mjs';

import { declinedAfter } from './declined.mjs';
import { needsReconciliation, resetEntry } from './edit-entry.mjs';
import { unapprove } from './entry-approvals.mjs';
import { settled } from './grant-basis.mjs';
import { laneFor } from './policy.mjs';
import { group } from './summary.mjs';

/** @import { LaneContext } from './types.d.ts' */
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
export const restart = e => {
  const next = {
    ...resetEntry(e),
    history: [...(e.history ?? []), restarted].slice(-20),
  };
  unapprove(next);
  return next;
};

/** Waiting work keeps its approvals over a rebuild, but not over other
 * settings: an earlier release can have changed them and left the approvals.
 * @param {Entry} e - Queued work
 * @param {string} terms - Digest of the current settings
 * @returns {Entry} It without approvals given under other ones */
const underOwnTerms = (e, terms) => {
  const kept = e.approvals?.filter(a => !a.terms || a.terms === terms);
  return kept?.length === e.approvals?.length ? e : { ...e, approvals: kept };
};

/** The queue outlives a change of its settings. What the old ones allowed does
 * not: no approval, grant, check result or candidate from before counts.
 * @param {Lane} lane - Stored queue
 * @param {string} terms - Digest of the current settings
 * @returns {Lane} The same queue if they did not change */
export function underTerms(lane, terms) {
  const entries = lane.entries.map(e => underOwnTerms(e, terms));
  if (lane.terms === terms) {
    return { ...lane, entries };
  }
  const busy = pushed({ ...lane, entries });

  return {
    ...lane,
    terms,
    grant: undefined,
    ...(lane.grant && {
      grantEnded: {
        why: 'settings',
        basis: lane.grant.basis,
        until: lane.grant.until,
        by: lane.grant.actor,
      },
    }),
    declined: declinedAfter(lane, lane.grant),
    entries: entries.map(e =>
      e.state === 'waiting' ||
      busy.has(e) ||
      ['Failed', 'Retired'].includes(group(e))
        ? e
        : restart(e)
    ),
  };
}

/** At the save that drops a grant for other settings, names them.
 * @param {LaneContext} ctx - Leader
 * @param {Lane} next - Queue about to be stored */
export async function settleGrantEnd(ctx, next) {
  if (!next.grantEnded?.until) {
    return;
  }
  const project = await ctx.services.projects.get(next.project);
  const { basis } = await laneFor(ctx, project, next.base);
  next.grantEnded = settled(next.grantEnded, basis, ctx.clock.now());
}

/** @param {LaneContext} ctx - Leader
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
