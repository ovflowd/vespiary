import { forbidden, conflict, VespiaryError } from '#core/errors.mjs';
import { decisionDetail } from '#services/decisions.mjs';

import { markSelfStarted, nameContributors } from '../contributors.mjs';
import { askToTurnOn } from './alerts.mjs';
import {
  countedApprovals,
  grantState,
  mayApprove,
  partsOf,
  rulesFor,
  settle,
  turnedDownBy,
} from './approvals.mjs';
import { landingUnits, leaderOf } from './batch.mjs';
import { dropGrant } from './declined.mjs';
import { edit } from './edit-entry.mjs';
import {
  approvalsOf,
  boundTo,
  ofThisVersion,
  unapprove,
} from './entry-approvals.mjs';
import { restsOnGrant } from './grant-cover.mjs';
import { policyFor } from './policy.mjs';
import { group } from './summary.mjs';
import { approver } from './tally.mjs';
import { isTokenProof, tokenRefusal } from './token-approval.mjs';

/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { Approval } from '#services/types.d.ts' */
/** @import { Entry, Lane } from './types.d.ts' */
/** @import { output } from 'zod' */
/** @import { controls } from './control.mjs' */
/** @typedef {Awaited<ReturnType<typeof policyFor>>} Policy */

const ended =
  'Another person can approve this work now, so the queue asks again';
const approvalLost =
  'Whoever approved this can no longer authorize landings, so the queue asks again';
const raised = 'This needs more approvals now, so the queue waits for them';
/** Why a grant ended, for the history of the work it no longer covers. */
const grantEnds = {
  lost: 'Whoever gave the standing approval can no longer authorize landings, so it ended',
  rules: 'The landing approval rule changed, so the standing approval ended',
  unkeyed:
    'Automatic landing was turned on in an earlier release, which kept no record of the passkey, so it ended',
};

/** What allowed a landing stopped counting before the push. */
export class ApprovalEnded extends VespiaryError {
  /** Stop the pending push when its approval is no longer valid. */
  constructor() {
    super('E_CONFLICT', 'The landing is no longer approved');
  }
}

/** @param {ModuleContext} ctx - Daemon
 * @param {Lane} lane - Current queue
 * @param {string} id - Work to approve
 * @param {string} actor - Caller
 * @returns {Promise<boolean>} Whether they had a part in the work */
export async function assertApprover(ctx, lane, id, actor) {
  const entry = lane.entries.find(e => e.id === id);
  if (!entry) {
    return false;
  }
  const { denied, own, already } = await mayApprove(ctx, lane, entry, actor);
  if (denied) {
    throw already ? conflict(denied) : forbidden(denied);
  }
  return Boolean(own);
}

/** A token takes nothing back that its person said no to, and approves
 * nothing they asked for.
 * @param {ModuleContext} ctx - Daemon
 * @param {Lane} lane - Queue of the entry
 * @param {Entry} entry - Tested work
 * @param {string} by - Person whose token approves */
export async function assertTokenWork(ctx, lane, entry, by) {
  const { vetoes } = await turnedDownBy(ctx, lane, entry);
  /** @type {string|undefined} */
  let why = 'You turned this down, and no token takes that back.';
  if (!vetoes.includes(by)) {
    why = await tokenRefusal(ctx, lane, partsOf(lane, entry), by);
  }
  if (why) {
    throw forbidden(`${why} Approve it on the dashboard.`);
  }
}

/** Keeps an owner's word on a landing as an answered approval.
 * @param {ModuleContext} ctx - Daemon
 * @param {Lane} lane - Project queue
 * @param {output<typeof controls>} input - Decision
 * @param {string} actor - Who decided, whose right the queue checked */
export async function recordLand(ctx, lane, input, actor) {
  const { action, id } = input;
  if (action === 'approve' || action === 'grant') {
    const requester =
      lane.entries.find(e => e.id === id)?.requester ?? 'merge-queue';
    const approval = await ctx.services.approvals.create(
      {
        kind: 'land',
        summary: `Land ${input.candidate ?? 'reviewed work'} on ${lane.name}/${lane.base}`,
        requestedBy: requester,
        detail: { ...input, queue: lane.key },
        jobId: action === 'approve' ? id : undefined,
      },
      { system: true }
    );
    await ctx.services.approvals.decide(approval.id, {
      approve: true,
      by: actor,
      via: 'merge-queue',
      roles: ['owner'],
      landingChecked: true,
    });
  }
}

/** What the audit log keeps of an approval of one's own work.
 * @param {boolean} [own] - Whether the person had a part in it
 * @returns {{ selfApproved: boolean; } | { selfApproved?: undefined; }}
 * Empty metadata unless the person approved work they had a part in.
 */
export const ownApproval = own => (own ? { selfApproved: true } : {});

const open = new Set(['needs decision', 'approved', 'landing', 'checking']);

/** No candidate is there to land yet, but approvals carry over to the next. */
const unbuilt = new Set(['waiting', 'rebasing', 'repairing']);

/** Stop a landing. One push carries a whole batch, so all of it waits again.
 * @param {Lane} lane - Current queue
 * @param {Entry} entry - Work that may not land as it stands */
export const takeBack = (lane, entry) => {
  for (const item of landingUnits(lane, leaderOf(lane, entry))) {
    delete item.accepted;
    // Checks that still run have to finish first.
    if (
      (item === entry && item.state !== 'checking') ||
      item.state === 'landing'
    ) {
      item.state = 'needs decision';
      delete item.actor;
      delete item.ready;
    }
  }
};

/** The last word before a push: everything counts again. What may no longer
 * land must not stay stored as `landing`.
 * @param {ModuleContext} ctx - Leader
 * @param {Lane} lane - Current queue
 * @param {Entry} entry - Work about to land
 * @param {Policy} policy - Queue requirements */
export const assertStands = async (ctx, lane, entry, policy) => {
  const who = await approver(ctx, lane, entry, policy);
  if (!who || who !== entry.actor) {
    takeBack(lane, entry);
    throw new ApprovalEnded();
  }
};

/** @param {Entry} entry - Work whose landing stopped
 * @param {string} why - What its history says about it */
const note = (entry, why) => {
  entry.history = [...(entry.history ?? []), why].slice(-20);
};

/** A standing approval ends for good once its giver loses the right or the
 * rule it was given under changes.
 * @param {ModuleContext} ctx - Leader
 * @param {Lane} lane - Queue without a push under way
 * @returns {Promise<keyof typeof grantEnds|undefined>} Why it ended, if it did */
export const endGrant = async (ctx, lane) => {
  if (!lane.grant) {
    return;
  }
  const state = await grantState(ctx, lane);
  if (state === 'stands') {
    return;
  }
  dropGrant(lane, ctx.clock.now(), { why: state, by: lane.grant.actor });
  for (const entry of lane.entries) {
    delete entry.accepted;
    if (!entry.approved && ['Waiting', 'Landing'].includes(group(entry))) {
      if (entry.state === 'landing') {
        if (!restsOnGrant(entry)) {
          continue;
        }
        takeBack(lane, entry);
      }
      note(entry, grantEnds[state]);
    }
  }
  return state;
};

/** @param {Approval} approval - Linked landing request
 * @returns {boolean} Whether the answer authorized landing */
export function choseLanding(approval) {
  const { options, choice } = decisionDetail(approval);
  const picked = options.find(option => option.label === choice);
  return approval.state === 'approved' && picked?.action?.type === 'land';
}

/** Releases before 0.2.0 kept one approval, and could ask again during a CI
 * wait. That request supersedes it, even when the checks have recovered.
 * @param {ModuleContext} ctx - Leader
 * @param {Lane} lane - Queue of the entry
 * @param {Entry} entry - Approved work
 * @returns {Promise<boolean>} Whether its approval was dropped */
const askedAgain = async (ctx, lane, entry) => {
  if (entry.approvals || !entry.decisionRef) {
    return false;
  }
  const answer = await ctx.services.approvals.get(entry.decisionRef);
  if (choseLanding(answer)) {
    return false;
  }
  takeBack(lane, entry);
  unapprove(entry);
  return true;
};

/** Which version the approvals of unbuilt work are about is not known yet, so
 * only those go that their giver lost.
 * @param {ModuleContext} ctx - Leader
 * @param {Lane} lane - Queue of the entry
 * @param {Entry} entry - Work without a candidate to land */
const dropLost = async (ctx, lane, entry) => {
  const held = approvalsOf(entry);
  const { kept, lost } = await countedApprovals(ctx, lane, entry, held);
  if (kept.length < held.length) {
    entry.approvals = kept;
    note(entry, lost ? approvalLost : ended);
  }
};

/** @param {ModuleContext} ctx - Leader
 * @param {Lane} lane - Queue of the entry
 * @param {Entry} entry - Any work
 * @returns {Promise<boolean>} Whether it has a candidate whose approvals have to be counted again */
const holdsApproval = async (ctx, lane, entry) => {
  if (entry.accepted && entry.decisionRef) {
    const { vetoes } = await turnedDownBy(ctx, lane, entry);
    if (vetoes.length) {
      delete entry.accepted;
    }
  }
  if (!approvalsOf(entry).length) {
    return false;
  }
  if (unbuilt.has(entry.state)) {
    await dropLost(ctx, lane, entry);
  }
  if (!open.has(entry.state)) {
    return false;
  }
  const superseded = await askedAgain(ctx, lane, entry);
  return !superseded;
};

/** Take back what no longer allows a landing: a standing approval, and every
 * approval that stopped counting, which is gone for good. The rest of a batch
 * keeps its own.
 * Work from before the queue kept the names of its people, or the mark of work
 * that Vespiary started, gets them first.
 * @param {ModuleContext} ctx - Leader
 * @param {Lane} lane - Queue without a push under way */
export const withdrawEnded = async (ctx, lane) => {
  await markSelfStarted(ctx, lane);
  if (lane.entries.some(e => e.inFlight)) {
    return;
  }
  await nameContributors(ctx, lane);
  const grantEnd = await endGrant(ctx, lane);
  if (grantEnd === 'unkeyed') {
    await askToTurnOn(ctx, lane);
  }
  for (const entry of lane.entries) {
    const judged = await holdsApproval(ctx, lane, entry);
    if (!judged) {
      continue;
    }
    const { kept, lost } = await countedApprovals(ctx, lane, entry);
    const dropped = kept.length < ofThisVersion(entry).length;
    entry.approvals = kept;
    const { minApprovals } = await rulesFor(ctx, lane);
    let short = kept.length < minApprovals;
    if (entry.approved && !short) {
      const { vetoes } = await turnedDownBy(ctx, lane, entry);
      short = vetoes.length > 0;
    }
    const unmarked = short && Boolean(entry.approved);
    if (unmarked) {
      delete entry.approved;
      delete entry.approvedBase;
      delete entry.approvedHead;
    }
    if (!dropped && !unmarked) {
      continue;
    }
    const project = await ctx.services.projects.get(lane.project);
    const policy = await policyFor(ctx, project);
    const stands = await approver(ctx, lane, entry, policy);
    if (!stands) {
      takeBack(lane, entry);
      delete entry.decisionRef;
      const why = lost ? approvalLost : ended;
      note(entry, dropped ? why : raised);
    }
  }
};

/** An approval in the queue supersedes an earlier answer, such as Keep parked.
 * An open request stays for whoever else has to approve.
 * @param {ModuleContext} ctx - Daemon
 * @param {Entry} entry - Work just approved */
async function dropAnswered(ctx, entry) {
  if (!entry.decisionRef) {
    return;
  }
  const { state } = await ctx.services.approvals.get(entry.decisionRef);
  if (state !== 'pending') {
    delete entry.decisionRef;
  }
}

/** Add the caller's approval, and mark the entry once there are enough.
 * @param {ModuleContext} ctx - Daemon
 * @param {Lane} lane - Project queue
 * @param {output<typeof controls>} input - What to approve
 * @param {{by:string,at:number,passkey?:string}} caller - Who, when and with which passkey or token
 * @returns {Promise<boolean>} Whether they had a part in the work */
export async function approve(ctx, lane, input, caller) {
  const own = await assertApprover(ctx, lane, input.id, caller.by);
  const entry = /** @type {Entry} */ (
    lane.entries.find(e => e.id === input.id)
  );
  if (entry && isTokenProof(caller.passkey)) {
    await assertTokenWork(ctx, lane, entry, caller.by);
  }
  const bound = entry ? boundTo(lane, entry) : {};
  edit(lane.entries, input, { ...caller, ...bound });
  await dropAnswered(ctx, entry);
  const enough = await settle(ctx, lane, entry);
  if (enough) {
    entry.state = 'approved';
  }
  return own;
}
