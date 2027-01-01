// Who approves an entry as it stands now: people, a standing approval, or the
// orchestrator where one approval is enough and nobody has a say. And what
// would land without enough people.

import {
  countedApprovals,
  grantState,
  rulesFor,
  turnedDownBy,
} from './approvals.mjs';
import { ORCHESTRATOR } from './constants.mjs';
import { grantCovers } from './grant-cover.mjs';
import { orchestratorVerdict } from './orchestrator-approval.mjs';

/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { Approval, Entry, Lane } from './types.d.ts' */
/** @import { Policy } from './grant-cover.mjs' */
/** @import { Judged } from './approvals.mjs' */

/** Every approval of an entry as it stands now, and what is still missing.
 * @param {ModuleContext} ctx - Daemon
 * @param {Judged} lane - Current queue
 * @param {Entry} entry - Tested candidate
 * @param {Policy} policy - Queue requirements
 * @returns {Promise<{ kept: Approval[]; people: string[]; covers: string | undefined; granted: string | undefined; turned: string[]; vetoes: string[]; count: number; needed: number; }>} The counted approvals, who gave them and what is missing.
 */
export const tally = async (ctx, lane, entry, policy) => {
  const { kept } = await countedApprovals(ctx, lane, entry);
  let covers = grantCovers(lane, entry, ctx.clock.now(), policy);
  if (covers) {
    const state = await grantState(ctx, lane);
    if (state !== 'stands') {
      covers = undefined;
    }
  }
  const { all: turned, vetoes } = await turnedDownBy(ctx, lane, entry);
  const people = kept.map(({ by }) => by);
  let verdict;
  if (!covers && !turned.length && !people.length) {
    verdict = await orchestratorVerdict(ctx, lane, entry, policy);
  }
  // Read last, so a rule raised in this moment already holds the landing.
  const { minApprovals } = await rulesFor(ctx, lane);
  if (verdict?.may && minApprovals === 1) {
    covers = ORCHESTRATOR;
  }
  const granted = turned.length ? undefined : covers;
  const count = new Set(granted ? [...people, granted] : people).size;

  return {
    kept,
    people,
    covers,
    granted,
    turned,
    vetoes,
    count,
    needed: minApprovals,
  };
};

/** Who allows an entry to land: the last of enough people, else whoever's
 * standing approval completes the number, else the orchestrator.
 * @param {ModuleContext} ctx - Daemon
 * @param {Judged} lane - Current queue
 * @param {Entry} entry - Tested candidate
 * @param {Policy} policy - Queue requirements
 * @returns {Promise<string|undefined>} Nobody if it needs a decision */
export const approver = async (ctx, lane, entry, policy) => {
  const { people, granted, vetoes, count, needed } = await tally(
    ctx,
    lane,
    entry,
    policy
  );
  if (vetoes.length || count < needed) {
    return;
  }
  return people.length >= needed ? people.at(-1) : granted;
};

/** @typedef {{granted:Entry[],orchestrated:Set<Entry>,orchestrator:boolean}} Resting */

/** The orchestrator's approval holds as a grant without a giver does, also
 * once a person approved what it had already selected.
 * @param {ModuleContext} ctx - Leader
 * @param {{lane:Lane,units:Entry[]}} work - What one push would land
 * @param {Policy} policy - Queue requirements
 * @returns {Promise<Resting>} Those that would land on the standing approval or
 * the orchestrator's, which of them on the latter, and whether that is all */
export const restingOnGrant = async (ctx, { lane, units }, policy) => {
  /** @type {Entry[]} */
  const granted = [];
  /** @type {Set<Entry>} */
  const orchestrated = new Set();
  for (const item of units) {
    const { people, needed, covers } = await tally(ctx, lane, item, policy);
    const by = item.actor ?? covers;
    const enough = by && new Set([...people, by]).size >= needed;
    if (by === ORCHESTRATOR || covers === ORCHESTRATOR) {
      orchestrated.add(item);
      granted.push(item);
    } else if (lane.grant && people.length < needed && Boolean(enough)) {
      granted.push(item);
    }
  }
  const orchestrator =
    granted.length > 0 && orchestrated.size === granted.length;
  return { granted, orchestrated, orchestrator };
};
