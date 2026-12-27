import { accessFor, can, projectResource } from '#access/index.mjs';
import { listed } from '#access/sensitive.mjs';
import { isDecision } from '#services/decision-input.mjs';
import { decisionDetail } from '#services/decisions.mjs';
import { lostApprovers } from '#services/landing-approvers.mjs';
import {
  digestRules,
  resolveRules,
  UPGRADED_RULES,
} from '#services/landing-rules.mjs';

import { contributors, ownPart } from '../contributors.mjs';
import { inherited, givenOn, ofThisVersion } from './entry-approvals.mjs';
import { replaced } from './range-approval.mjs';

/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { Person, Approval as Request } from '#services/types.d.ts' */
/** @import { Approval, Entry, Lane } from './types.d.ts' */
/** @import { policyFor } from './policy.mjs' */
/** @typedef {{denied?:string,own?:boolean,lost?:boolean}} Right */
/** @typedef {Pick<Lane,'project'|'name'|'entries'>} Owned */
/** @typedef {Pick<Lane,'project'|'name'|'base'|'entries'|'grant'>} Judged */
/** @typedef {Pick<Entry,'id'|'author'|'requester'|'people'>} Tested */
/** @typedef {Pick<Awaited<ReturnType<typeof policyFor>>,'approvalMode'|'autoLandAfterRepair'|'checkReaders'> & {checks?:string[][]}} Policy */

// Who may approve a landing, how many approvals count and why not. Every
// answer holds only for the moment it is given, so it is asked for again.

const HOUR_MS = 3600 * 1000;

export const NEEDS_OWNER =
  'Only an owner, or an admin or developer of the project, can approve landing, on the dashboard with a passkey.';

/** @param {ModuleContext} ctx - Daemon
 * @param {Pick<Lane,'project'>} lane - Queue of the project
 * @returns {Promise<typeof UPGRADED_RULES>} The landing approval rule there */
export const rulesFor = async ({ services }, { project }) => {
  // Read in a transaction, a change of another member is never missed.
  const defaults = await services.kv.transaction(() =>
    services.settings.get('landing')
  );
  const found = await services.projects.find(project);
  return resolveRules(defaults, found?.providerOverrides);
};

/** @param {ModuleContext} ctx - Daemon
 * @param {Pick<Lane,'project'|'name'>} lane - Queue of the project
 * @returns {Promise<Person[]>} The people the project lets approve */
const allowedIn = async ({ services }, { project, name }) => {
  const allowed = await accessFor(services.people).peopleWith(
    'decision.authorize',
    projectResource({ id: project, name })
  );
  return allowed;
};

/** Whether a landing may rest on someone. A person can lose the role or the
 * account after they approved.
 * @param {ModuleContext} ctx - Daemon
 * @param {Pick<Lane,'project'|'name'>} lane - Queue of the project
 * @param {string} actor - Who approved, or gave the standing approval
 * @returns {Promise<boolean>} Whether they are a person who can authorize landings on the project now */
export const holdsRight = async (ctx, lane, actor) => {
  const allowed = await allowedIn(ctx, lane);
  return allowed.some(({ id }) => actor === `person:${id}`);
};

/** @param {ModuleContext} ctx - Daemon
 * @param {Pick<Lane,'project'|'name'>} lane - Queue of the project
 * @returns {Promise<{id:string,name:string}[]>} Who can approve on the dashboard now */
export const approversOf = async (ctx, lane) => {
  const allowed = await allowedIn(ctx, lane);
  const passkeys = await ctx.services.webSessions.listCredentials();
  const holders = new Set(passkeys.map(({ personId }) => personId));
  return allowed.filter(({ id }) => holders.has(id));
};

/** @param {ModuleContext} ctx - Daemon
 * @param {{actor?:string,by?:string,passkey?:string}} given - An approval or a standing one
 * @returns {Promise<boolean>} False once the passkey it was given with is gone or somebody else's */
export const passkeyStands = async (ctx, { actor, by = actor, passkey }) => {
  // What an earlier release stored names none.
  if (!passkey) {
    return true;
  }
  const passkeys = await ctx.services.webSessions.listCredentials();
  return passkeys.some(
    ({ id, personId }) => id === passkey && `person:${personId}` === by
  );
};

/** Another person who can approve landings, or may in a moment.
 * @param {ModuleContext} ctx - Daemon
 * @param {Owned} lane - Queue of the project
 * @param {string} me - Person who approves their own work
 * @returns {Promise<{hint?:string}|undefined>} Nobody, or what this person can do if the other cannot approve yet */
const someoneElse = async (ctx, lane, me) => {
  const { webSessions, kv } = ctx.services;
  const able = await approversOf(ctx, lane);
  if (able.length !== 1 || able[0].id !== me) {
    return {};
  }
  const passkeys = await webSessions.listCredentials();
  if (passkeys.some(({ personId }) => !personId)) {
    return {
      hint: 'A passkey belongs to nobody. Give it to a person or remove it to approve this yourself.',
    };
  }
  const allowed = await allowedIn(ctx, lane);
  const invites = await webSessions.listInvites();
  const invited = allowed.find(
    ({ id }) => id !== me && invites.some(({ person }) => person?.id === id)
  );
  if (invited) {
    const as = can(invited, 'instance.owner')
      ? 'as an owner'
      : 'and may approve landing here';
    return {
      hint: `${invited.name} has an open invite ${as}. Withdraw it to approve this yourself.`,
    };
  }
  // Or one owner could take the other's right and approve a moment later.
  const now = ctx.clock.now();
  const lost = await lostApprovers(kv, now, lane.project);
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

/** Decide whether someone may approve the landing of an entry. Their own work
 * counts where the rule says so, or while nobody else can approve.
 * @param {ModuleContext} ctx - Daemon
 * @param {Owned} lane - Queue of the entry
 * @param {Tested} entry - Tested work
 * @param {string} actor - Who approves. Only a person can
 * @returns {Promise<Right>} Why not, and whether they had a part in the work */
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
  const { countOwnApprovals } = await rulesFor(ctx, lane);
  if (countOwnApprovals) {
    return { own: true };
  }
  const other = await someoneElse(ctx, lane, person);
  if (!other) {
    return { own: true };
  }
  const denied = `${part}, so another person has to approve it.`;

  return {
    own: true,
    denied: other.hint ? `${denied} ${other.hint}` : denied,
  };
};

/** `landingRight`, and what else keeps somebody from approving now.
 * @param {ModuleContext} ctx - Daemon
 * @param {Judged} lane - Queue of the entry
 * @param {Entry} entry - Tested work
 * @param {string} actor - Who would approve
 * @returns {Promise<Right & {already?:boolean}>} Why not */
export const mayApprove = async (ctx, lane, entry, actor) => {
  const right = await landingRight(ctx, lane, entry, actor);
  if (right.denied) {
    return right;
  }
  const { vetoes: turned } = await turnedDownBy(ctx, lane, entry);
  // Approving takes back one's own rejection.
  if (turned.includes(actor)) {
    return right;
  }
  if (turned.length) {
    const names = await namesOf(ctx, turned);
    return {
      ...right,
      denied: `${listed(names)} turned this down. Withdraw that before you approve.`,
    };
  }
  const { kept } = await countedApprovals(ctx, lane, entry);
  return kept.some(({ by }) => by === actor)
    ? { ...right, already: true, denied: 'You approved this already.' }
    : right;
};

/** Every approval that counts now, checked again each time.
 * @param {ModuleContext} ctx - Daemon
 * @param {Owned} lane - Queue of the entry
 * @param {Entry} entry - Tested work
 * @param {Approval[]} [held] - Which of its approvals to judge
 * @returns {Promise<{kept:Approval[],lost:boolean}>} Those that count, and whether one stopped because its giver lost the right or the passkey */
export const countedApprovals = async (
  ctx,
  lane,
  entry,
  held = ofThisVersion(entry)
) => {
  /** @type {Approval[]} */
  const kept = [];
  let lost = false;
  for (const approval of held) {
    const right = await landingRight(ctx, lane, entry, approval.by);
    const keyed = await passkeyStands(ctx, approval);
    if (!right.denied && keyed) {
      kept.push(approval);
    } else {
      lost ||= Boolean(right.lost) || !keyed;
    }
  }
  return { kept, lost };
};

/** @param {Request} request - Answered request about landing this work
 * @returns {{held:boolean,no:boolean}} Whether it stops a standing approval, as
 * every answer but yes and a dismissal do, and whether it is a no. An approval
 * of something else is none, nor is a dismissal */
const answerOf = request => {
  const { options, choice } = decisionDetail(request);
  // A job files other requests with any detail it likes.
  const decision = isDecision(request);
  const picked = decision
    ? options.find(({ label }) => label === choice)
    : undefined;
  const yes = picked?.action?.type === 'land';
  const denied = request.state === 'denied';
  const other = request.state === 'approved' && !yes;
  return {
    held: denied || other || request.dismissed === true,
    no: denied || (decision && other),
  };
};

/** @param {ModuleContext} ctx - Daemon
 * @param {string} jobId - Work
 * @returns {Promise<Request[]>} Every answered request about it, so none drops out behind newer ones */
const answersTo = async ({ services }, jobId) => {
  const query = { jobId, state: /** @type {const} */ ('decided'), limit: 200 };
  let page = await services.approvals.list(query);
  const all = [...page];
  while (page.length === query.limit) {
    const before = page.at(-1)?.id;
    page = await services.approvals.list({ ...query, before });
    all.push(...page);
  }
  return all;
};

/** @param {Judged} lane - Current queue
 * @param {Entry} entry - Its work
 * @returns {Entry[]} The work and what it continues or repairs */
const partsOf = (lane, entry) => {
  // A removed round is never linked to the next one, but shares its series.
  const earlier = lane.entries.filter(
    row => row.series && row.series === entry.series && row.id < entry.id
  );
  return [entry, ...replaced(lane, entry), ...earlier];
};

/** @param {Judged} lane - Current queue
 * @param {Entry} entry - Its work
 * @returns {{parts:Set<Entry>,liftedAt:(part:Entry,by:string)=>number}} The work
 * and what it continues or repairs, and when a rejection of one of those was
 * last taken back. A newer round taking one back counts, an older one does not */
const roundsOf = (lane, entry) => {
  const parts = new Set(partsOf(lane, entry));
  const series = lane.entries.filter(
    row => row.series && row.series === entry.series
  );
  const lifts = [...new Set([...parts, ...series])]
    .filter(row => row.lifted)
    .map(row => ({
      lifted: row.lifted,
      covers: new Set(partsOf(lane, row).map(({ id }) => id)),
    }));
  /** @param {Entry} part - Where it was turned down
   * @param {string} by - Who did
   * @returns {number} When it was last taken back, or 0.
   */
  const liftedAt = (part, by) =>
    Math.max(
      0,
      ...lifts
        .filter(({ covers }) => covers.has(part.id))
        .flatMap(({ lifted }) => [lifted?.['*'] ?? 0, lifted?.[by] ?? 0])
    );
  return { parts, liftedAt };
};

/** Who answered a request to land this work, an earlier round of it, or what it
 * continues or repairs, without saying yes. That holds until they approve it or
 * an owner withdraws the rejection.
 * @param {ModuleContext} ctx - Daemon
 * @param {Judged} lane - Queue of the request
 * @param {Entry} entry - Its work
 * @returns {Promise<{all:string[],vetoes:string[]}>} Everyone, who each stop a
 * standing approval, and the people who said no, who stop every approval */
export const turnedDownBy = async (ctx, lane, entry) => {
  /** @type {Set<string>} */
  const all = new Set();
  /** @type {Set<string>} */
  const vetoes = new Set();
  const { parts, liftedAt } = roundsOf(lane, entry);
  for (const part of parts) {
    const answered = await answersTo(ctx, part.id);
    for (const request of answered) {
      const { deciderPersonId, decidedBy, decidedAt } = request;
      const by = deciderPersonId
        ? `person:${deciderPersonId}`
        : String(decidedBy);
      const { held, no } = answerOf(request);
      if (
        held &&
        decisionDetail(request).landing?.base === lane.base &&
        Number(decidedAt) > liftedAt(part, by)
      ) {
        all.add(by);
        if (no && by.startsWith('person:')) {
          vetoes.add(by);
        }
      }
    }
  }
  return { all: [...all], vetoes: [...vetoes] };
};

/** Earlier work that lands with an entry: what its combined range adds, and
 * check repairs, unless the queue found that the entry does not hold them.
 * @param {Judged} lane - Current queue
 * @param {Entry} entry - Approved work
 * @returns {Entry[]} The entries it replaced */
function carried(lane, { range, repairs, ...entry }) {
  const heads = new Set(range?.bases.slice(0, -1));
  return replaced(lane, entry).filter(
    ({ id, head, gate }) =>
      heads.has(head) || (gate?.of && (repairs?.includes(id) ?? true))
  );
}

/** Whether the standing approval of a lane is about this work: it never covers
 * work its giver had a part in or that was reviewed before it, and a waived
 * review leaves a changed patch to a person.
 * @param {Judged} lane - Current queue and grant
 * @param {Entry} entry - Tested candidate
 * @param {number} now - Current time
 * @param {Policy} policy - Queue requirements
 * @returns {string|undefined} Its giver */
export function grantCovers(lane, entry, now, policy) {
  const { repair, candidate } = entry;
  const { grant } = lane;
  const vetted =
    !repair ||
    repair.report.equivalent === true ||
    Boolean(candidate && repair.approved === candidate);
  const parts = [entry, ...carried(lane, entry)];
  const repaired = repair || parts.some(({ gate }) => gate?.of);
  if (
    !grant ||
    inherited(entry, policy) ||
    grant.until <= now ||
    (entry.unproven && entry.unproven === candidate) ||
    policy.approvalMode !== 'standing' ||
    !vetted ||
    (!policy.autoLandAfterRepair && repaired)
  ) {
    return;
  }
  const covered = parts.every(
    part => !ownPart(part, grant.actor) && grant.since <= part.reviewedAt
  );
  return covered ? grant.actor : undefined;
}

/** A standing approval ends with the rule it was given under, the right of its
 * giver and the passkey it was given with.
 * @param {ModuleContext} ctx - Daemon
 * @param {Judged} lane - Queue with a grant
 * @returns {Promise<'stands'|'rules'|'lost'>} Why it ended, if it did */
export const grantState = async (ctx, lane) => {
  const grant = /** @type {NonNullable<Lane['grant']>} */ (lane.grant);
  // Only an owner gives one, so it ends when its giver is no owner any more.
  const owners = await accessFor(ctx.services.people).peopleWith(
    'instance.owner',
    { scope: 'system' }
  );
  const held = owners.some(({ id }) => grant.actor === `person:${id}`);
  const keyed = await passkeyStands(ctx, grant);
  if (!held || !keyed) {
    return 'lost';
  }
  const rules = await rulesFor(ctx, lane);
  return (grant.rules ?? digestRules(UPGRADED_RULES)) === digestRules(rules)
    ? 'stands'
    : 'rules';
};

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
  const granted = turned.length ? undefined : covers;
  // Read last, so a rule raised in this moment already holds the landing.
  const { minApprovals } = await rulesFor(ctx, lane);
  const people = kept.map(({ by }) => by);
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
 * standing approval completes the number.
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

/** Mark an entry that enough people approved.
 * @param {ModuleContext} ctx - Daemon
 * @param {Judged} lane - Current queue
 * @param {Entry} entry - Tested candidate
 * @returns {Promise<boolean>} Whether they are enough */
export const settle = async (ctx, lane, entry) => {
  const { kept } = await countedApprovals(ctx, lane, entry);
  const { vetoes } = await turnedDownBy(ctx, lane, entry);
  const { minApprovals } = await rulesFor(ctx, lane);
  if (vetoes.length || kept.length < minApprovals) {
    return false;
  }
  // An earlier release reads the mark as an approval of this very candidate.
  if (kept.every(approval => givenOn(entry, approval))) {
    entry.approved = kept.at(-1)?.by;
    entry.approvedBase = entry.base;
    entry.approvedHead = entry.candidate;
  }
  return true;
};

/** @param {ModuleContext} ctx - Daemon
 * @param {string[]} actors - People, or whoever answered without being one
 * @returns {Promise<string[]>} Their names */
export const namesOf = async ({ services }, actors) => {
  const people = await services.people.list();
  return actors.map(
    actor =>
      people.find(({ id }) => actor === `person:${id}`)?.name ?? String(actor)
  );
};

/** A passkey id is nobody's business but the queue's.
 * @template {Pick<Lane,'grant'|'entries'>} T
 * @param {T} queue - A queue about to be shown
 * @returns {T} It without them */
export const withoutPasskeys = queue => ({
  ...queue,
  grant: queue.grant && { ...queue.grant, passkey: undefined },
  entries: queue.entries.map(entry => ({
    ...entry,
    approvals: entry.approvals?.map(({ passkey: _passkey, ...given }) => given),
  })),
});
