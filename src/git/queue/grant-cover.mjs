import { cutText, onOneLine, truncate } from '#core/text.mjs';
import {
  repairedTests,
  startedByItself,
} from '#services/queue/self-started.mjs';

import { ownPart } from '../contributors.mjs';
import { ORCHESTRATOR } from './constants.mjs';
import { commitKey, reviewKey } from './declined.mjs';
import { inherited, ofThisVersion } from './entry-approvals.mjs';
import { entryPolicy } from './planned-checks.mjs';
import { replaced } from './range-approval.mjs';
import { vetted } from './repair-policy.mjs';

/** @import { DecisionInput } from '#services/decision-types.d.ts' */
/** @import { Job } from '#services/types.d.ts' */
/** @import { Entry, Lane } from './types.d.ts' */
/** @import { policyFor } from './policy.mjs' */
/** @typedef {Pick<Lane,'entries'|'grant'>} Granted */
/** @typedef {Pick<Awaited<ReturnType<typeof policyFor>>,'approvalMode'|'autoLandAfterRepair'|'checkReaders'> & {checks?:string[][]}} Policy */

// What work a standing or automatic approval is about. Whether it still stands
// is in `approvals.mjs`.

/** A grant stored by an earlier release names the review only.
 * @param {Pick<NonNullable<Lane['grant']>,'excluded'|'excludedCommits'>} grant - Current authorization
 * @param {Entry} entry - Reviewed work
 * @returns {boolean} Whether its giver left it out */
const excludes = ({ excluded, excludedCommits }, entry) =>
  Boolean(
    excludedCommits?.includes(commitKey(entry)) ||
    excluded?.includes(reviewKey(entry))
  );

/** The actor is the last person who approved, or whoever gave the grant that
 * completes the number.
 * @param {Entry} entry - Work selected to land
 * @returns {boolean} Whether it lands on a grant */
export const restsOnGrant = entry =>
  entry.actor !== ORCHESTRATOR &&
  !ofThisVersion(entry).some(({ by }) => by === entry.actor);

/** An owner who left a commit out of a grant said "not this one". For the
 * orchestrator that holds after the grant is gone.
 * @param {Granted & Pick<Lane,'declined'>} lane - Current queue
 * @param {Entry} entry - Reviewed work
 * @returns {boolean} Whether an owner left it out */
export const declined = (lane, entry) =>
  excludes(lane.grant ?? {}, entry) ||
  Boolean(lane.declined?.includes(commitKey(entry)));

/** Earlier work that lands with an entry: what its combined range adds, and
 * check repairs, unless the queue found that the entry does not hold them.
 * @param {Granted} lane - Current queue
 * @param {Entry} entry - Approved work
 * @returns {Entry[]} The entries it replaced */
export function carried(lane, { range, repairs, ...entry }) {
  const heads = new Set(range?.bases.slice(0, -1));
  return replaced(lane, entry).filter(
    ({ id, head, gate }) =>
      heads.has(head) || (gate?.of && (repairs?.includes(id) ?? true))
  );
}

/** @param {Entry} entry - Reviewed work
 * @param {NonNullable<Lane['grant']>} grant - Current authorization
 * @returns {boolean} Whether the grant covers this review. One left unticked
 * can share its timestamp, so it is named */
export const includesReview = (entry, grant) =>
  !excludes(grant, entry) &&
  (grant.since <= entry.reviewedAt ||
    Boolean(grant.covered?.includes(reviewKey(entry))));

/** Only checks can tell whether what a queue fix wrote works, and only usage
 * whether another model reviewed it.
 * @param {Entry} entry - Work that would land
 * @param {Policy} policy - Queue requirements
 * @returns {boolean} Whether a person has to look at it */
const unconfirmed = ({ mergeFix }, { checks }) =>
  Boolean(mergeFix && (mergeFix !== 'independent' || !checks?.length));

/** @param {Entry[]} parts - All reviews carried into the landing
 * @param {NonNullable<Lane['grant']>} grant - Current authorization
 * @returns {string|undefined} Why a review falls outside the grant */
function outsideGrant(parts, grant) {
  for (const part of parts) {
    if (ownPart(part, grant.actor)) {
      return 'The owner who granted approval contributed to this work.';
    }
    if (excludes(grant, part)) {
      return 'This review was excluded from the grant.';
    }
    if (!includesReview(part, grant)) {
      return 'Reviewed before approval. Include waiting work or approve this landing separately.';
    }
  }
}

/** @param {Job} job - Work entering the queue
 * @returns {Pick<Entry,'ciRepairWork'|'selfStarted'|'issueTask'>} Why it goes by
 * protected paths, kept on its entry */
export const entryMarks = job => ({
  ciRepairWork: Boolean(job.metadata.ciRepairWork) || undefined,
  selfStarted: startedByItself(job) || undefined,
  issueTask: Boolean(job.metadata.issueTask) || undefined,
});

/** @param {Entry} part - Work that would land
 * @returns {boolean|undefined} Whether it goes by protected paths: Vespiary
 * started it, or it is for an issue that anybody may have written */
export const unaskedWork = ({ selfStarted, ciRepairWork, issueTask }) =>
  selfStarted || ciRepairWork || issueTask;

/** Longest path or test name a person is shown. */
const SHOWN = 200;

/** As many tests as can wait in a project. */
const TESTS_NAMED = 20;

/** Nothing tells whether a repaired test still runs, so a person is told.
 * @param {Entry[]} parts - Work that would land
 * @returns {string} That, with the names of the tests */
function unchecked(parts) {
  const names = repairedTests(parts).filter(name => onOneLine(name));
  const more = names.length - TESTS_NAMED;
  const listed = names.slice(0, TESTS_NAMED).map(shownPath).join(', ');
  const list = listed && `: ${listed}${more > 0 ? ` and ${more} more` : ''}`;
  return `Vespiary did not check that ${listed ? 'these' : 'the repaired'} tests ran, so a removed or renamed one would look repaired${list}.`;
}

/** @param {Entry[]} parts - A repair of tests and what lands with it
 * @param {string|null|undefined} path - A protected file it changes, null when
 * that could not be read
 * @param {string|false|undefined} eased - What the queue guesses was eased
 * @returns {string} What the person who has to approve it is told */
function repairedNotice(parts, path, eased) {
  // A protected file is never left out for what a test file may do.
  const look = [
    path && `it changes ${shownPath(path)}`,
    path === null && 'which files it changes could not be checked',
    eased,
  ]
    .filter(Boolean)
    .join('; ');
  // One test file can be both what is named and what the guess is about.
  const once = path ? look.replace(`; ${shownPath(path)} `, ', which ') : look;
  return `Needs you: this work repairs flaky or slow tests, and a person approves each such landing.${once && ` Look first: ${once}.`} ${unchecked(parts)}`;
}

/** @param {Entry} entry - Work to land
 * @param {Entry[]} [parts] - It and the earlier work that lands with it
 * @returns {string|undefined} Why a person has to approve this candidate:
 * Vespiary started the work itself or it is an issue's, and it changes a
 * protected path or nobody could tell */
export function unaskedChange(entry, parts = [entry]) {
  const { candidate, head, reviewedBase, protectedChange: note } = entry;
  // Work without a candidate cannot land, and is read while it gets one.
  if (!candidate) {
    return;
  }
  const current = note?.head === head && note.base === reviewedBase;
  const path = current ? note.path : null;
  // Nobody can tell from its output whether a test still asks the same.
  if (parts.some(part => part.testRepair)) {
    return repairedNotice(parts, path, current && note.eased);
  }
  if (!parts.some(unaskedWork) || path === '') {
    return;
  }
  const why = parts.some(part => part.selfStarted || part.ciRepairWork)
    ? 'Needs you: Vespiary started this work itself'
    : 'Needs you: this work is for an issue that anybody may have written';
  if (path === null) {
    return `${why} and could not check which files it changes.`;
  }
  return `${why}, and it changes ${shownPath(path)}.`;
}

const OUTSIDE =
  'Needs you: this work is for an issue that anybody may have written.';

/** No standing or automatic approval lands the work of an issue, whatever it
 * changes.
 * @param {Entry} entry - Work to land
 * @param {Entry[]} [parts] - It and the earlier work that lands with it
 * @returns {string|undefined} Why a person has to approve it, as far as the
 * files it changes or its issue say */
export const heldFor = (entry, parts = [entry]) =>
  unaskedChange(entry, parts) ??
  (parts.some(part => part.issueTask) ? OUTSIDE : undefined);

/** Longest context a decision takes. */
const CONTEXT_MAX = 12_000;

/** An agent words its own request to land, so the warning about a repair of
 * tests or the work of an issue goes on that too.
 * @param {DecisionInput} input - What the agent asks
 * @param {Entry} entry - Work it asks about
 * @returns {DecisionInput} It, saying first why it needs a person */
export function withWarning(input, entry) {
  const warned = (entry.testRepair || entry.issueTask) && heldFor(entry);
  if (!warned) {
    return input;
  }
  const context = cutText(`${warned} ${input.context}`, CONTEXT_MAX);
  return { ...input, context };
}

/** @param {string} path - A changed file, or another name from the project
 * @returns {string} It in a sentence */
export const shownPath = path =>
  `\`${truncate(onOneLine(path).replaceAll('`', "'"), SHOWN)}\``;

/** @param {string|undefined} warning - What a request warns about
 * @param {Entry} entry - Work it asks about
 * @param {string} [why] - Why the orchestrator may not approve it
 * @returns {string} What a person reads before the request itself */
export const before = (warning, entry, why) =>
  [warning, heldFor(entry) ?? why]
    .filter(Boolean)
    .map(text => `${text} `)
    .join('');

/** @param {Entry} entry - Work needing approval
 * @param {Entry[]} parts - It and the earlier work that lands with it
 * @param {Policy} policy - Queue requirements
 * @returns {boolean} Whether what an agent made of it needs a person */
function needsPerson({ repair, candidate }, parts, policy) {
  const repaired =
    repair || parts.some(({ gate, mergeFix }) => gate?.of || mergeFix);
  return Boolean(
    (repair && !vetted(repair, candidate)) ||
    parts.some(part => unconfirmed(part, policy)) ||
    (!policy.autoLandAfterRepair && repaired)
  );
}

/** What keeps any grant from covering a candidate, whoever gives it and when.
 * @param {Granted} lane - Current queue
 * @param {Entry} entry - Work needing approval
 * @param {Policy} policy - Queue requirements
 * @returns {string|undefined} Why it needs an individual approval */
export function candidateGrantReason(lane, entry, policy) {
  if (entry.unproven && entry.unproven === entry.candidate) {
    return entry.reason || 'A person must approve this candidate.';
  }
  if (entry.needsLook) {
    return entry.needsLook;
  }
  if (inherited(entry, entryPolicy(policy, entry))) {
    return 'Checks that also fail on the target need individual approval.';
  }
  const parts = [entry, ...carried(lane, entry)];
  const held = heldFor(entry, parts);
  if (held) {
    return held;
  }
  return needsPerson(entry, parts, policy)
    ? 'This repair needs individual approval.'
    : undefined;
}

/** A grant must cover the entry and all that lands with it. It never covers
 * work its giver had a part in, and a waived review leaves a changed patch to a
 * person.
 * @param {Granted} lane - Current queue and grant
 * @param {Entry} entry - Tested candidate
 * @param {number} now - Leader time
 * @param {Policy} policy - Queue requirements
 * @returns {string|undefined} Why no grant covers this entry */
export function grantReason(lane, entry, now, policy) {
  const { grant } = lane;
  if (
    !grant ||
    policy.approvalMode !== (grant.automatic ? 'automatic' : 'standing')
  ) {
    return 'An owner must activate approval with a passkey.';
  }
  if (grant.until <= now) {
    return 'The approval window expired.';
  }
  return (
    candidateGrantReason(lane, entry, policy) ??
    outsideGrant([entry, ...carried(lane, entry)], grant)
  );
}

/** @param {Granted} lane - Current queue and grant
 * @param {Entry} entry - Tested candidate
 * @param {number} now - Leader time
 * @param {Policy} policy - Queue requirements
 * @returns {string|undefined} Who gave the grant, if it covers this entry */
export const grantCovers = (lane, entry, now, policy) =>
  grantReason(lane, entry, now, policy) ? undefined : lane.grant?.actor;
