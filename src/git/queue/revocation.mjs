import { SWITCH_NAMESPACE } from '#services/orchestrator-switch.mjs';

import { saveControl } from './adoption.mjs';
import { landingUnits } from './batch.mjs';
import { ORCHESTRATOR } from './constants.mjs';
import { dropGrant } from './declined.mjs';
import { restsOnGrant } from './grant-cover.mjs';
import { ApprovalEnded, takeBack } from './landing-approval.mjs';
import { readLane, saveLane } from './state.mjs';

/** @import {ModuleContext} from '#src/types.d.ts' */
/** @import {Project} from '#services/types.d.ts' */
/** @import {QueueControl,QueuePosition,Lane} from './types.d.ts' */
/** @import {Behind} from './control.mjs' */

/** @param {ModuleContext} ctx - Daemon
 * @param {Project} p - Git project
 * @param {Lane} old - Queue with a possible push in flight
 * @param {QueueControl & {behind?:Behind}} command - Request to end authorization */
export async function revoke(ctx, p, old, { input, actor, behind }) {
  const { audit } = ctx.services;
  const { id, action } = input;
  const lane = structuredClone(old);
  dropGrant(lane, ctx.clock.now(), { why: 'revoked', by: actor });
  for (const entry of lane.entries) {
    delete entry.accepted;
  }
  // Preserve a push in flight for the leader to verify. Otherwise, return
  // entries already selected for the next push to their decision state.
  if (!lane.entries.some(e => e.inFlight)) {
    for (const entry of lane.entries) {
      const noPerson = restsOnGrant(entry) || entry.actor === ORCHESTRATOR;
      if (entry.state === 'landing' && noPerson) {
        takeBack(lane, entry);
      }
    }
  }
  await ctx.services.kv.transaction(async () => {
    await saveControl(ctx, p, {
      old,
      lane,
      action,
    });
    // Whoever withdraws an approval does not want work to go on landing
    // without a person.
    await ctx.services.kv.set(SWITCH_NAMESPACE, p.id, { on: false });
    await audit.record({
      actor,
      ...behind,
      via: 'merge-queue',
      action: 'merge.revoke',
      target: id,
      data: input,
    });
  });
}

/** Revocation can race the pre-push check. Only when authorization stopped
 * the push do we know that we can withdraw its marker on the revoked lane.
 * Save from the current snapshot and leave all other entries alone.
 * @param {ModuleContext} ctx - Leader
 * @param {Project} p - Git project
 * @param {QueuePosition & {old:Lane}} work - Interrupted push
 * @param {unknown} error - Reason it stopped */
export async function saveStopped(ctx, p, { old, lane, entry }, error) {
  if (error instanceof ApprovalEnded && old.grant) {
    const current = await readLane(ctx, p, old.base);
    const next = structuredClone(current);
    const stopped = next.entries.find(e => e.id === entry.id);
    const original = old.entries.find(e => e.id === entry.id);
    if (
      !current.grant &&
      stopped?.inFlight &&
      stopped.inFlight === original?.inFlight
    ) {
      delete stopped.inFlight;
      takeBack(next, stopped);
      await saveLane(ctx, current, next);
      return;
    }
  }
  await saveLane(ctx, old, lane);
}

/** @param {QueuePosition} work - Selected entries
 * @param {Lane} latest - Fresh authorization record
 * @param {number} now - Leader time
 * @param {boolean} [granted] - Whether any of them lands on the grant */
export function checkRevocation(
  { lane, entry },
  latest,
  now,
  granted = landingUnits(lane, entry).some(restsOnGrant)
) {
  if (!granted) {
    return;
  }
  if (
    !latest.grant ||
    latest.grant.until <= now ||
    JSON.stringify(latest.grant) !== JSON.stringify(lane.grant)
  ) {
    takeBack(lane, entry);
    throw new ApprovalEnded();
  }
}
