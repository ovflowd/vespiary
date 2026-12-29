import { accessFor, projectResource } from '#access/index.mjs';
import { HOUR_MS } from '#core/constants.mjs';
import { forbidden, VespiaryError } from '#core/errors.mjs';
import { decisionDetail } from '#services/decisions.mjs';
import { lostApprovers } from '#services/landing-approvers.mjs';
import { authorityRevision } from '#services/landing-revisions.mjs';

import { contributors, nameContributors, ownPart } from '../contributors.mjs';
import { landingUnits, leaderOf } from './batch.mjs';
import { group } from './summary.mjs';

/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { Approval } from '#services/types.d.ts' */
/** @import { Entry, Lane } from './types.d.ts' */
/** @typedef {{denied?:string,own?:boolean,alone?:boolean,lost?:boolean}} Right */
/** @typedef {Pick<Lane,'project'|'name'|'entries'>} Owned */
/** @typedef {Pick<Entry,'id'|'author'|'requester'|'people'>} Tested */

export const NEEDS_OWNER =
  'Only an owner can approve landing, on the dashboard with a passkey.';

const ended =
  'Another person can approve this work now, so the queue asks again';
const approvalLost =
  'Whoever approved this can no longer authorize landings, so the queue asks again';
const grantLost =
  'Whoever gave the standing approval can no longer authorize landings, so it ended';

/** What allowed a landing stopped counting before the push. */
export class ApprovalEnded extends VespiaryError {
  /** Stop the pending push when its approval is no longer valid. */
  constructor() {
    super('E_CONFLICT', 'The landing is no longer approved');
  }
}

/** Whether a landing may rest on someone. Asked anew every time, because a
 * person can lose the role or the account after they approved.
 * @param {ModuleContext} ctx - Daemon
 * @param {Pick<Lane,'project'|'name'>} lane - Queue of the project
 * @param {string} actor - Who approved, or gave the standing approval
 * @returns {Promise<boolean>} Whether they are a person who can authorize landings on the project now */
export const holdsRight = async ({ services }, { project, name }, actor) => {
  const allowed = await accessFor(services.people).peopleWith(
    'decision.authorize',
    projectResource({ id: project, name })
  );

  return allowed.some(({ id }) => actor === `person:${id}`);
};

/** @param {ModuleContext} ctx - Daemon
 * @param {Lane} lane - Current grant and project
 * @param {string} actor - Grant giver
 * @returns {Promise<boolean>} Whether the same authority still holds */
async function grantStands(ctx, lane, actor) {
  if (lane.grant?.actor !== actor) {
    return false;
  }
  const revision = await authorityRevision(ctx.services.kv, actor);
  return (
    revision === (lane.grant.authorityRevision ?? 0) &&
    holdsRight(ctx, lane, actor)
  );
}

/** Another person who can approve landings, or may in a moment.
 * @param {ModuleContext} ctx - Daemon
 * @param {Owned} lane - Queue of the project
 * @param {string} me - Person who approves their own work
 * @returns {Promise<{hint?:string}|undefined>} Nobody, or what this person can do if the other cannot approve yet */
const otherApprover = async ({ services, clock }, { project, name }, me) => {
  const allowed = await accessFor(services.people).peopleWith(
    'decision.authorize',
    projectResource({ id: project, name })
  );
  const passkeys = await services.webSessions.listCredentials();
  const holders = new Set(passkeys.map(({ personId }) => personId));
  const able = allowed.filter(({ id }) => holders.has(id));
  if (able.length !== 1 || able[0].id !== me) {
    return {};
  }
  if (holders.has(null)) {
    return {
      hint: 'A passkey belongs to nobody. Give it to a person or remove it to approve this yourself.',
    };
  }
  const invites = await services.webSessions.listInvites();
  const invited = allowed.find(
    ({ id }) => id !== me && invites.some(({ person }) => person?.id === id)
  );
  if (invited) {
    return {
      hint: `${invited.name} has an open invite as an owner. Withdraw it to approve this yourself.`,
    };
  }
  const now = clock.now();
  const lost = await lostApprovers(services.kv, now);
  const last = lost
    .filter(({ id }) => id !== me)
    .toSorted((a, b) => b.until - a.until)[0];
  if (last) {
    const hours = Math.ceil((last.until - now) / HOUR_MS);

    return {
      hint: `${last.name} could until recently, so you can approve it yourself in ${hours} ${hours === 1 ? 'hour' : 'hours'}.`,
    };
  }
};

/** Decide whether someone may approve the landing of an entry. Another person
 * has to, unless nobody else can. An answer holds only for the moment it is
 * given, so the queue asks again before it lands.
 * @param {ModuleContext} ctx - Daemon
 * @param {Owned} lane - Queue of the entry
 * @param {Tested} entry - Tested work
 * @param {string} actor - Who approves. Only a person can
 * @returns {Promise<Right>} Why not, and whether it is their own work or they are the only approver */
export const landingRight = async (ctx, lane, entry, actor) => {
  const person = /^person:(.+)$/.exec(actor)?.[1];
  if (!person) {
    return { denied: NEEDS_OWNER };
  }
  const held = await holdsRight(ctx, lane, actor);
  if (!held) {
    return { denied: NEEDS_OWNER, lost: true };
  }
  let { people } = entry;
  if (!people) {
    people = await contributors(ctx, lane, entry);
  }
  const part = ownPart({ ...entry, people }, actor);
  if (!part) {
    return {};
  }
  const other = await otherApprover(ctx, lane, person);
  if (!other) {
    return { alone: true };
  }
  const denied = `${part}, so another person has to approve it.`;

  return {
    own: true,
    denied: other.hint ? `${denied} ${other.hint}` : denied,
  };
};

/** @param {ModuleContext} ctx - Daemon
 * @param {Lane} lane - Current queue
 * @param {string} id - Work to approve
 * @param {string} actor - Caller
 * @returns {Promise<boolean>} Whether they approve their own work because nobody else can */
export async function assertApprover(ctx, lane, id, actor) {
  const entry = lane.entries.find(e => e.id === id);
  if (!entry) {
    return false;
  }
  const { denied, alone } = await landingRight(ctx, lane, entry, actor);
  if (denied) {
    throw forbidden(denied);
  }
  return Boolean(alone);
}

/** The last word before a push.
 * @param {ModuleContext} ctx - Leader
 * @param {Lane} lane - Current queue
 * @param {Entry} entry - Work about to land */
export const assertStands = async (ctx, lane, entry) => {
  const actor = entry.actor ?? '';
  if (entry.approved !== actor) {
    const held = await grantStands(ctx, lane, actor);
    if (!held) {
      throw new ApprovalEnded();
    }
    return;
  }
  const { denied } = await landingRight(ctx, lane, entry, actor);
  if (denied) {
    throw new ApprovalEnded();
  }
};

/** What the audit log keeps of an approval of one's own work.
 * @param {boolean} [alone] - Whether nobody else could approve
 * @returns {{ selfApproved: boolean; onlyApprover: boolean; } | { selfApproved?: undefined; onlyApprover?: undefined; }}
 * Empty metadata unless the requester was the only approver.
 */
export const ownApproval = alone =>
  alone ? { selfApproved: true, onlyApprover: true } : {};

const open = new Set(['needs decision', 'approved', 'landing', 'checking']);

/** Stop a landing. One push carries a whole batch, so all of it waits again.
 * @param {Lane} lane - Current queue
 * @param {Entry} entry - Work that may not land as it stands */
export const takeBack = (lane, entry) => {
  for (const item of landingUnits(lane, leaderOf(lane, entry))) {
    // Checks that still run have to finish first.
    if (
      (item === entry && item.state !== 'checking') ||
      item.state === 'landing'
    ) {
      item.state = 'needs decision';
      delete item.actor;
    }
  }
};

/** @param {Entry} entry - Work whose landing stopped
 * @param {string} why - What its history says about it */
const note = (entry, why) => {
  entry.history = [...(entry.history ?? []), why].slice(-20);
};

/** A standing approval ends for good once its giver loses the right.
 * @param {ModuleContext} ctx - Leader
 * @param {Lane} lane - Queue without a push under way */
export const endGrant = async (ctx, lane) => {
  const { grant } = lane;
  if (!grant) {
    return;
  }
  const held = await grantStands(ctx, lane, grant.actor);
  if (held) {
    return;
  }
  delete lane.grant;
  for (const entry of lane.entries) {
    if (!entry.approved && ['Waiting', 'Landing'].includes(group(entry))) {
      if (entry.state === 'landing') {
        takeBack(lane, entry);
      }
      note(entry, grantLost);
    }
  }
};

/** @param {Approval} approval - Linked landing request
 * @returns {boolean} Whether the answer authorized landing */
export function choseLanding(approval) {
  const { options, choice } = decisionDetail(approval);
  const picked = options.find(option => option.label === choice);
  return approval.state === 'approved' && picked?.action?.type === 'land';
}

/** @param {Lane} lane - Current queue
 * @param {Entry} entry - Work whose individual approval no longer applies */
function withdrawApproval(lane, entry) {
  takeBack(lane, entry);
  delete entry.approved;
  delete entry.approvedBase;
  delete entry.approvedHead;
}

/** Take back what no longer allows a landing: a standing approval or an approval
 * whose giver lost the right, and an approval that its own author or requester
 * gave while nobody else could, once somebody else can. The rest of a batch
 * keeps its own.
 * Work from before the queue kept the names of its people gets them first.
 * @param {ModuleContext} ctx - Leader
 * @param {Lane} lane - Queue without a push under way */
export const withdrawEnded = async (ctx, lane) => {
  if (lane.entries.some(e => e.inFlight)) {
    return;
  }
  await nameContributors(ctx, lane);
  await endGrant(ctx, lane);
  for (const entry of lane.entries) {
    if (!entry.approved || !open.has(entry.state)) {
      continue;
    }
    // Older leaders could ask again during a CI wait. The linked request
    // supersedes the earlier approval, even when the checks have recovered.
    if (entry.decisionRef) {
      const answer = await ctx.services.approvals.get(entry.decisionRef);
      if (!choseLanding(answer)) {
        withdrawApproval(lane, entry);
        continue;
      }
    }
    const { denied, lost } = await landingRight(
      ctx,
      lane,
      entry,
      entry.approved
    );
    if (!denied) {
      continue;
    }
    withdrawApproval(lane, entry);
    delete entry.decisionRef;
    note(entry, lost ? approvalLost : ended);
  }
};
