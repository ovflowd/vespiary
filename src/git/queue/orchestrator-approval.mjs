// Whether the orchestrator may approve a candidate. It is worked out each
// time and never stored as a yes, and whatever cannot be told asks a person.

import { askedBy } from '../contributors.mjs';
import { holdsRight, namesOf, rulesFor } from './approvals.mjs';
import {
  candidateGrantReason,
  carried,
  declined,
  shownPath,
} from './grant-cover.mjs';
import { reviewDecisionReason } from './grant-reviews.mjs';
import { policyFor } from './policy.mjs';

/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { Entry, Lane } from './types.d.ts' */
/** @import { Policy } from './grant-cover.mjs' */
/** @import { Judged } from './approvals.mjs' */

/** @param {ModuleContext} ctx - Daemon
 * @param {Judged} lane - Current queue
 * @returns {Promise<boolean>} Whether the project's switch is on and one
 * approval is needed */
export const switchedOn = async (ctx, lane) => {
  const { minApprovals, orchestratorApproves } = await rulesFor(ctx, lane);
  const { project } = lane;
  const switches = await ctx.services.projects.orchestratorApprovals([project]);
  const on = switches.get(project)?.own ?? orchestratorApproves;
  return minApprovals === 1 && on === true;
};

/** @param {Entry} entry - Work to land
 * @returns {string|undefined} Why the files it changes ask a person */
function changedReason(entry) {
  const { candidate, head, reviewedBase, protectedChange: note } = entry;
  // Work without a candidate cannot land, and is read while it gets one.
  if (!candidate) {
    return;
  }
  const current = note?.head === head && note.base === reviewedBase;
  const path = current ? note.path : null;
  if (path) {
    return `Needs you: it changes ${shownPath(path)}.`;
  }
  if (path !== '' || note?.candidate !== candidate) {
    return 'Needs you: the files it changes could not be checked.';
  }
}

/** @param {string} text - Why a person has to approve
 * @returns {string} It, as something to act on */
const needsYou = text =>
  text.startsWith('Needs you') ? text : `Needs you. ${text}`;

/** @param {Judged} lane - Current queue
 * @param {Entry} entry - Work to land
 * @param {Policy} policy - Queue requirements
 * @returns {string|undefined} What the entry itself says against it */
function entryReason(lane, entry, policy) {
  const parts = [entry, ...carried(lane, entry)];
  if (parts.some(part => declined(lane, part))) {
    return 'Needs you: an owner left it out of a standing approval.';
  }
  const reason =
    changedReason(entry) ?? candidateGrantReason(lane, entry, policy);
  return reason && needsYou(reason);
}

/** A person who may not land must not get their work landed by asking for it.
 * Work that nobody asked for has no such person, and neither has the text of an
 * issue that somebody only added as a task.
 * @param {ModuleContext} ctx - Daemon
 * @param {Judged} lane - Current queue
 * @param {Entry} entry - Work to land
 * @returns {Promise<string|undefined>} Why who asked for it asks a person */
const askerReason = async (ctx, lane, entry) => {
  const parts = [entry, ...carried(lane, entry)];
  const { names, known, outside } = await askedBy(ctx, lane, parts);
  if (outside) {
    return 'Needs you: it works on an issue, whose words anybody may have written.';
  }
  if (!known || names.some(name => !name.startsWith('person:'))) {
    return 'Needs you: nobody can tell who asked for it.';
  }
  for (const name of names) {
    const may = await holdsRight(ctx, lane, name);
    if (!may) {
      const [who] = await namesOf(ctx, [name]);
      return `Needs you: ${who} asked for it and may not approve landings here.`;
    }
  }
};

/** The checks GitHub requires are not part of this: what it may approve still
 * waits for them like a standing approval.
 * @param {ModuleContext} ctx - Daemon
 * @param {Judged} lane - Current queue
 * @param {Entry} entry - Tested candidate
 * @param {Policy} policy - Queue requirements
 * @returns {Promise<{may:boolean,why?:string}>} Whether it may, and why not
 * where the project lets it at all */
export async function orchestratorVerdict(ctx, lane, entry, policy) {
  const on = await switchedOn(ctx, lane);
  if (!on) {
    return { may: false };
  }
  const own = entryReason(lane, entry, policy);
  if (own) {
    return { may: false, why: own };
  }
  const asker = await askerReason(ctx, lane, entry);
  if (asker) {
    return { may: false, why: asker };
  }
  const queue = /** @type {Lane} */ (lane);
  const review = await reviewDecisionReason(ctx, queue, entry, true);
  if (!review) {
    return { may: true };
  }
  // A request shows the warning about a branch by itself.
  const { reason } = review;
  return { may: false, why: reason && needsYou(reason) };
}

/** @param {ModuleContext} ctx - Daemon
 * @param {Judged} lane - Current queue
 * @param {Entry} entry - Tested candidate
 * @returns {Promise<string|undefined>} Why the orchestrator leaves it to a
 * person, where the project lets it approve */
export const keptFrom = async (ctx, lane, entry) => {
  const project = await ctx.services.projects.get(lane.project);
  const policy = await policyFor(ctx, project);
  const { why } = await orchestratorVerdict(ctx, lane, entry, policy);
  return why;
};
