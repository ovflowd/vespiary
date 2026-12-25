import { conflict } from '#core/errors.mjs';

import { landingTip, landingUnits, leaderOf } from './batch.mjs';
import {
  needsReconciliation,
  sortEntries,
  waitingEntry,
} from './edit-entry.mjs';
import { inspectCandidate } from './inspect-landing.mjs';
import { deliver, saveOutcome } from './queue-audit.mjs';

/** @import {z} from 'zod' */
/** @import {Project} from '#services/types.d.ts' */
/** @import {ModuleContext} from '#src/types.d.ts' */
/** @import {Lane,controls} from './merge.mjs' */

/** One push carried the whole batch, so any member settles all of them.
 * @param {ModuleContext} ctx - Daemon
 * @param {Project} p - Target project
 * @param {Lane} old - Snapshot before verification
 * @param {{input:z.infer<typeof controls>,actor:string}} decision - Owner decision */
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
      lane.entries[lane.entries.indexOf(item)] = waitingEntry(item);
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
