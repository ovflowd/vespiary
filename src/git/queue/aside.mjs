// Work that waits for a person steps aside, so the rest of its branch lands.
// It is neither built nor checked again until enough people approved it.

import { approver } from './approvals.mjs';
import { landingUnits, releaseAll } from './batch.mjs';
import { isAside, needsReconciliation, resetEntry } from './edit-entry.mjs';
import { givenOn, ofThisVersion } from './entry-approvals.mjs';
import { remote } from './land.mjs';
import { requestLanding } from './landing-decision.mjs';
import { nextEntry } from './merge.mjs';
import { requeue } from './retry.mjs';
import { holdGranted } from './standing-grant.mjs';

/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { Project } from '#services/types.d.ts' */
/** @import { policyFor } from './policy.mjs' */
/** @import { QueueWork } from './land.mjs' */
/** @import { Entry, Lane } from './types.d.ts' */
/** @typedef {Awaited<ReturnType<typeof policyFor>>} Policy */

const again = 'Approved. The checks run again on the target before it lands';

/** A repair counts only on the target it was made on, and what stands aside is
 * built again once the target moved. So repaired work holds the branch.
 * @param {Entry} entry - Tested work that needs a person */
const stepAside = entry => {
  entry.state = 'needs decision';
  if (!entry.repair) {
    entry.aside = true;
  }
};

/** Let approved work land. What was rebuilt since its approval is only marked,
 * and starts in the next pass.
 * @param {Entry} leader - Entry or batch
 * @param {Entry[]} units - Its work
 * @param {string[]} actors - Who allows each of them to land */
export function allowLanding(leader, units, actors) {
  const seen = units.every(item =>
    ofThisVersion(item).every(approval => givenOn(item, approval))
  );
  for (const [index, item] of units.entries()) {
    item.actor = actors[index];
    item.state = seen ? 'landing' : 'needs decision';
  }
  if (!seen) {
    leader.ready = true;
  }
}

/** @param {Lane} lane - Current queue
 * @param {Entry} entry - Entry that was just checked
 * @param {{who:string|undefined,held:boolean}} standing - Who allows it to
 * land, and whether a standing approval waits for required checks */
export function conclude(lane, entry, { who, held }) {
  if (held) {
    return;
  }
  if (!who) {
    stepAside(entry);
  } else if (nextEntry(lane) === entry) {
    allowLanding(entry, [entry], [who]);
  }
}

/** A release before this one pushes what it finds stored as `landing`. Work
 * that was rebuilt after its approval is only stored so together with the
 * marker of the push, which such a release never repeats.
 * @param {Lane} lane - Current queue
 * @param {Entry} entry - Next in line
 * @returns {boolean} Whether its push starts now */
export function startsLanding(lane, entry) {
  if (entry.ready) {
    for (const item of landingUnits(lane, entry)) {
      item.state = 'landing';
    }
    delete entry.ready;
  }
  return entry.state === 'landing';
}

/** Ask for the decisions of a batch or an entry. What leaves a batch is asked
 * on its own, so nothing new is filed just before it does: that request would
 * stay open beside the next one.
 * @param {ModuleContext} ctx - Leader
 * @param {Project} p - Git project
 * @param {{lane:Lane,units:Entry[],held:boolean}} asked - The work, and whether
 * a standing approval waits for required checks
 * @param {Policy} policy - Queue settings
 * @returns {Promise<(string|undefined)[]>} Who allows each of them to land */
export async function askFor(ctx, p, { lane, units, held }, policy) {
  // The required checks passed for it alone, or for the tip of its batch.
  const rules = { ...policy, waitForRequiredCI: false };
  /** @param {boolean} open - Whether to read open requests or to file new ones */
  const ask = async open => {
    for (const entry of units.filter(e => Boolean(e.decisionRef) === open)) {
      await requestLanding(ctx, p, { lane, entry, held }, rules);
    }
  };
  /** @returns {Promise<(string|undefined)[]>} Who allows each, as it stands */
  const allowing = async () => {
    const actors = [];
    for (const entry of units) {
      const who = await approver(ctx, lane, entry, policy);
      actors.push(who);
    }
    return actors;
  };
  await ask(true);
  const known = await allowing();
  if (known.some(Boolean) && !known.every(Boolean)) {
    return known;
  }
  await ask(false);
  return allowing();
}

/** A batch lands only when every job in it is approved, so what waits for a
 * person leaves what does not. Each approval stays with its job.
 * @param {Lane} lane - Current queue
 * @param {Entry[]} units - Tested batch, or a single entry
 * @param {(string|undefined)[]} actors - Who allows each of them to land */
export function stepOut(lane, units, actors) {
  const split = actors.some(Boolean);
  for (const [index, item] of units.entries()) {
    if (actors[index]) {
      lane.entries[lane.entries.indexOf(item)] = {
        ...resetEntry(item),
        reason: again,
      };
      continue;
    }
    if (split) {
      // Its request says that it lands with the others, so it is asked again,
      // and no check covered its commit without them.
      delete item.decisionRef;
      delete item.batch;
      delete item.leader;
      delete item.stackedOn;
      delete item.checkedHead;
      delete item.checkedBase;
      item.solo = true;
    }
    stepAside(item);
  }
}

/** Approved work that stood aside lands only as a commit that was checked on
 * the target of this moment, so it is built and checked again if the target
 * moved. That costs it no retry.
 * @param {Lane} lane - Current queue
 * @param {Entry} leader - Approved entry or batch, next in line
 * @param {string} tip - Target now
 * @returns {boolean} Whether it starts over */
function rejoin(lane, leader, tip) {
  const units = landingUnits(lane, leader);
  if (tip === leader.base && leader.checkedHead === leader.candidate) {
    units.forEach(item => delete item.aside);
    return false;
  }
  const ids = new Set(units.map(({ id }) => id));
  releaseAll(lane, leader);
  for (const entry of lane.entries.filter(({ id }) => ids.has(id))) {
    entry.reason = again;
  }
  return true;
}

/** @param {ModuleContext} ctx - Leader
 * @param {Project} p - Git project
 * @param {QueueWork} work - Entry in line
 * @param {Policy} policy - Queue settings
 * @returns {Promise<boolean>} Whether the target left it behind */
export async function catchUp(ctx, p, work, policy) {
  const { lane, entry } = work;
  const tip = await remote(ctx, p, work);
  if (entry.aside && rejoin(lane, entry, tip)) {
    return true;
  }
  if (tip === entry.base) {
    return false;
  }
  requeue(work, policy, ctx.clock.now());
  return true;
}

/** Nothing processes work that stands aside, so this keeps its request open,
 * takes an answer or a standing approval, and brings it back into line.
 * @param {ModuleContext} ctx - Leader
 * @param {Project} p - Git project
 * @param {Lane} lane - Leased queue
 * @param {Policy} policy - Queue settings */
async function tendAside(ctx, p, lane, policy) {
  // An unfinished push comes first. Only the remote knows how it ended.
  const unsure = lane.entries.some(e => e.inFlight || needsReconciliation(e));
  if (lane.paused || unsure) {
    return;
  }
  const waiting = lane.entries.filter(
    e => e.aside && !e.stackedOn && (isAside(e) || e.state === 'approved')
  );
  for (const leader of waiting) {
    try {
      const units = landingUnits(lane, leader);
      const work = { lane, entry: leader };
      const held = await holdGranted(ctx, p, work, policy);
      const actors = await askFor(ctx, p, { lane, units, held }, policy);
      if (!actors.every(Boolean)) {
        stepOut(lane, units, actors);
      } else if (!held) {
        units.forEach(item => (item.state = 'approved'));
      }
    } catch (error) {
      // The others must land all the same.
      ctx.log.warn(
        { err: error, job: leader.id },
        'Cannot ask about waiting work'
      );
    }
  }
}

/** @param {ModuleContext} ctx - Leader
 * @param {Project} p - Git project
 * @param {Lane} lane - Leased queue
 * @param {Policy} policy - Queue settings
 * @returns {Promise<Entry|undefined>} What the queue works on next, with
 * approved work back in line */
export async function takeNext(ctx, p, lane, policy) {
  await tendAside(ctx, p, lane, policy);
  return nextEntry(lane);
}
