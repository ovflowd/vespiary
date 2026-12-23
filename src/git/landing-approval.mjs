import { accessFor, projectResource } from '#access/index.mjs';
import { HOUR_MS } from '#core/constants.mjs';
import { forbidden, VespiaryError } from '#core/errors.mjs';
import { lostApprovers } from '#services/landing-approvers.mjs';

import { landingUnits, leaderOf } from './batch.mjs';
import { contributors, nameContributors, ownPart } from './contributors.mjs';

/** @import {ModuleContext} from '#src/types.d.ts' */
/** @import {Entry,Lane} from './merge.mjs' */
/** @typedef {{denied?:string,own?:boolean,alone?:boolean}} Right */
/** @typedef {Pick<Lane,'project'|'name'|'entries'>} Owned */
/** @typedef {Pick<Entry,'id'|'author'|'requester'|'people'>} Tested */

export const NEEDS_OWNER =
  'Only an owner can approve landing, on the dashboard with a passkey.';

const ended =
  'Another person can approve this work now, so the queue asks again';

/** An approval of one's own work stopped counting before it landed. */
export class ApprovalEnded extends VespiaryError {
  constructor() {
    super('E_CONFLICT', ended);
  }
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
  if (!entry.approved || entry.approved !== entry.actor) {
    return;
  }
  const { denied } = await landingRight(ctx, lane, entry, entry.approved);
  if (denied) {
    throw new ApprovalEnded();
  }
};

/** What the audit log keeps of an approval of one's own work.
 * @param {boolean} [alone] - Whether nobody else could approve */
export const ownApproval = alone =>
  alone ? { selfApproved: true, onlyApprover: true } : {};

const open = new Set(['needs decision', 'approved', 'landing']);

/** Take back approvals that their own author or requester gave while nobody
 * else could, once somebody else can. The rest of a batch keeps its own.
 * Work from before the queue kept the names of its people gets them first.
 * @param {ModuleContext} ctx - Leader
 * @param {Lane} lane - Queue without a push under way */
export const withdrawEnded = async (ctx, lane) => {
  if (lane.entries.some(e => e.inFlight)) {
    return;
  }
  await nameContributors(ctx, lane);
  for (const entry of lane.entries) {
    if (!entry.approved || !open.has(entry.state)) {
      continue;
    }
    const { denied } = await landingRight(ctx, lane, entry, entry.approved);
    if (!denied) {
      continue;
    }
    for (const item of landingUnits(lane, leaderOf(lane, entry))) {
      if (item === entry || item.state === 'landing') {
        item.state = 'needs decision';
        delete item.actor;
      }
    }
    delete entry.approved;
    delete entry.approvedBase;
    delete entry.approvedHead;
    delete entry.decisionRef;
    entry.history = [...(entry.history ?? []), ended].slice(-20);
  }
};
