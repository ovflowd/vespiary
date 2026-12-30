import { conflict } from '#core/errors.mjs';

import { deliver, saveOutcome } from './audit.mjs';
import { landingTip, landingUnits, leaderOf } from './batch.mjs';
import {
  needsReconciliation,
  sortEntries,
  waitingEntry,
} from './edit-entry.mjs';
import { unapprove } from './entry-approvals.mjs';
import { inspectCandidate } from './inspect-landing.mjs';

/** @import { QueueControl, Lane } from './types.d.ts' */
/** @import { Project } from '#services/types.d.ts' */
/** @import { ModuleContext } from '#src/types.d.ts' */

/** One push carried the whole batch, so any member settles all of them.
 * @param {ModuleContext} ctx - Daemon
 * @param {Project} p - Target project
 * @param {Lane} old - Snapshot before verification
 * @param {QueueControl} decision - Owner decision
 * @returns {Promise<{ tip: string; outcome: string; explanation: string; } | undefined>}
 * The recorded inspection for the candidate shared by the batch.
 */
export async function resolveOutcome(ctx, p, old, { input, actor }) {
  const lane = structuredClone(old);
  const named = lane.entries.find(e => e.id === input.id);
  const entry = named && leaderOf(lane, named);
  if (
    !entry ||
    !needsReconciliation(entry) ||
    (input.action === 'reconcile' && !input.outcome) ||
    !input.candidate ||
    ![named.candidate, landingTip(lane, entry).candidate].includes(
      input.candidate
    )
  ) {
    throw conflict('Expected an ambiguous landing and its exact candidate');
  }
  const inspection = await inspectCandidate(ctx, p, lane, entry);
  if (input.action === 'inspect') {
    return inspection;
  }
  const { tip, outcome } = inspection;
  if (input.outcome !== outcome) {
    throw conflict('Remote history contradicts the selected outcome');
  }
  const units = landingUnits(lane, entry);
  for (const item of units) {
    if (outcome !== 'not-landed') {
      item.state = 'landed';
      item.observedBase = tip;
      delete item.reason;
    } else {
      const next = waitingEntry(item);
      unapprove(next);
      lane.entries[lane.entries.indexOf(item)] = next;
    }
  }
  sortEntries(lane.entries);
  const keys = await saveOutcome(ctx, old, lane, {
    entries: units,
    operator: actor,
    observedBase: tip,
    outcome,
  });
  await deliver(ctx, keys);
}
