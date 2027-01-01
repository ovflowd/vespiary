import { plural } from './format.mjs';

/** @import { Tone } from '../types.d.ts' */

const unconfirmed =
  'This change may already be on the target, but the queue could not confirm it. Check the target, then remove the entry or queue a fix.';
const moving =
  'The target branch kept moving. Retry when fewer changes land on it.';
const candidate =
  'The integration branch kept changing. Retry to build a new one.';
const checksLost = 'The checks reported no result. Retry to run them again.';

/** @type {[RegExp, string]} */
const missingGrantCheck = [
  /^(?:The standing approval does not apply, so a person has to approve this|The orchestrator may not approve this, so a person has to)\. The protection of .+ names no required check\. Add a required status check\b.*/,
  'GitHub reported no required status checks at the last check for this candidate.',
];

/** Stored failures, including texts that earlier releases left on entries.
 * @type {[RegExp, string][]} */
const failures = [
  missingGrantCheck,
  [
    /^Automatic reintegration disabled/,
    'The target moved and automatic rebuilding is off. Retry to rebuild, or turn on “Requeue when the base moves” in settings.',
  ],
  [/^(?:Target kept moving|Target moved outside the queue)[\s\S]*/, moving],
  [/^Base or candidate changed too many times/, moving],
  [
    /^(?:Integration branch|Candidate) changed (?:repeatedly|too)[^]*/,
    candidate,
  ],
  [
    /^(?:INTEGRATED\s+EQUIVALENCE|Applying the reviewed range changes nothing)[\s\S]*/,
    unconfirmed,
  ],
  [
    /^Reviewed changes conflict with target\. Landing them[\s\S]*/,
    'Landing this would bring back a change the target has since removed. Queue a fix, or remove it.',
  ],
  [
    /^Reviewed changes conflict with target in (.+)/,
    'Conflicts with the target branch in $1. Queue a fix, or remove it.',
  ],
  [
    /^Reviewed changes conflict with target[\s\S]*/,
    'Conflicts with the target branch. Queue a fix, or remove it.',
  ],
  [
    /^New failures in checks (.+?)\. The target itself fails checks (.+?), which[^]*/,
    'The target branch itself fails checks $2. Fix them there, then retry. This work also fails checks $1.',
  ],
  [
    /^The target itself fails checks (\d+), which[^]*/,
    'Check $1 already fails on the target branch. Fix it there, then retry.',
  ],
  [
    /^The target itself fails checks (.+?), which[^]*/,
    'Checks $1 already fail on the target branch. Fix them there, then retry.',
  ],
  [/^Checks could not run\. ([^]+?)\.?$/, '$1, then retry.'],
  [
    /^(.+) lost its connection$/,
    '$1 lost its connection. Check the node, then retry.',
  ],
  [
    /^Git cannot run in its sandbox: [^]*/,
    'Git cannot run in its sandbox where the merge queue runs. Follow the alert of that node, then retry.',
  ],
  [
    /^(?:git \S+ failed: [^]*)?(?:ENOSPC\b|No space left on device)[^]*/i,
    'The disk where the merge queue runs is full. Free up space there, then retry.',
  ],
  [
    /^lease expired: node .*stopped heartbeating$/,
    'A node lost its connection. Check your nodes, then retry.',
  ],
  [
    /^New failures in checks (\d+)$/,
    'New failures in check $1. Open the candidate log, then queue a fix.',
  ],
  [
    /^New failures in checks (.+)/,
    'New failures in checks $1. Open the candidate log, then queue a fix.',
  ],
  [
    /^(`.+` could not run: (?:command not found|not executable))[\s\S]*/,
    "$1. Fix the command or the project's setup command, then retry.",
  ],
  [
    /^Base checks failed/,
    'The checks already fail on the target branch. Repair it, then retry.',
  ],
  [/^Missing (?:check (?:jobs|results)|checks)$/, checksLost],
  [
    /^Required checks no longer pass/,
    'Required CI no longer passes. Check CI, then retry.',
  ],
  [
    /^Base Required CI failed: /,
    'Required CI fails on the target branch. Repair it, then retry. Failed: ',
  ],
  [
    /^Required CI failed: /,
    'Required CI failed. Fix it or run it again, then retry. Failed: ',
  ],
  [
    /^Cannot establish the reviewed range[\s\S]*/,
    'The queue cannot tell which commits were reviewed. Queue a fix, or request a new review of the complete change.',
  ],
  [
    /^Unsigned or unverifiable commit ([a-f0-9]{7})[a-f0-9]*/,
    'Commit $1 has no signature the queue can verify. Sign it, then request a new review.',
  ],
  [
    /^gh could not refresh the login on ([^,\n]+)[\s\S]*/i,
    'The GitHub sign-in on $1 stopped working. Sign in again there, then retry.',
  ],
  [
    /^GitHub login refresh failed on (.+)/,
    'The GitHub sign-in on $1 stopped working.',
  ],
  [
    /^Integration checkout mismatch[\s\S]*/,
    'The integration started from the wrong commit. Retry to start over.',
  ],
  [
    /^git transport failed: network error[\s\S]*/i,
    'The Git host could not be reached. Retry in a moment.',
  ],
  [
    /^Reviewed head temporarily unavailable/,
    'The reviewed commit could not be fetched. Retry in a moment.',
  ],
  [
    /^Queue dependency cycle/,
    'These entries wait for each other. Remove one of them.',
  ],
  [
    /^Superseded by newer reviewed work/,
    'Newer reviewed work took its place. Remove it.',
  ],
  [
    /^Unknown landing outcome[\s\S]*/,
    'The queue could not tell whether this landed. Check the remote history before anything else lands.',
  ],
  [
    /^BLOCKER\b:?\s*/,
    'The integration agent stopped. Queue a fix, or remove it. Reason: ',
  ],
  [
    /^Integration failed$/,
    'The integration failed. Open its log, then retry or remove it.',
  ],
];

/** Why the queue itself dropped an entry, or did not take approved work.
 * @type {[RegExp, string][]} */
const drops = [
  [/^Review no longer covers this head/, 'the work changed after its review'],
  [/^Review older than (\d+) days/, 'its review was older than $1 days'],
  [/^Failed for more than (\d+) hours/, 'it had failed for over $1 hours'],
  [/^Reviewed branch moved/, 'its branch changed after the review'],
  [/^Source branch deleted/, 'its branch was deleted'],
  [/^job \S+ not found/, 'its job was deleted'],
  [
    /^Superseded by (?:another fix round|newer).*/,
    'a newer round of the work exists',
  ],
  [/^Missing read-only review/, 'its review no longer exists'],
  [
    /^(?:Latest review must approve|Review loop has no current approval).*/,
    'its latest review has not approved this commit',
  ],
  [
    /^Expected pushed work from this remote/,
    'its branch is not pushed to this repository',
  ],
  [
    /^(?:Enable automatic enrollment|Review approval requires manual).*/,
    'automatic queuing was off',
  ],
  [/^Queue dependencies first/, 'work it depends on is not in the queue'],
  [
    /^Source branch or reviewed commit already queued/,
    'another job in the queue has the same branch or commit',
  ],
  // Only an entry that left the queue still counts as queued here.
  [/^Already queued/, 'it was removed from the queue before'],
];

/** @param {[RegExp, string][]} rules - Known texts and their plain wording
 * @param {string} text - Stored reason
 * @returns {string|undefined} Plain wording of a known text */
const translate = (rules, text) => {
  const match = rules.find(([pattern]) => pattern.test(text));
  return match && text.replace(...match);
};

/** @param {string} [reason] - Stored failure, possibly with an error class
 * @returns {string} The failure on one line */
export const bareReason = (reason = '') =>
  reason
    .replace(/^(?:\w*Error:\s*)+/, '')
    .replaceAll(/\s+/g, ' ')
    .trim();

/** @param {string} [reason] - Stored failure
 * @returns {string} What happened and what to do about it */
export const plainReason = reason => {
  const text = bareReason(reason);
  return translate(failures, text) ?? text;
};

/** @param {string} [reason] - Saved reason a grant could not apply
 * @returns {string|undefined} The observed missing-check result */
export const lastMissingGrantCheck = reason =>
  translate([missingGrantCheck], bareReason(reason));

/** The server refuses to retry an entry until its fix failed or was cancelled.
 * @param {any} e - Queue entry
 * @returns {boolean} Whether a fix stands in for it */
export const beingFixed = ({ work }) =>
  work?.kind === 'fixReview' ||
  (work?.kind === 'fix' && !['failed', 'cancelled'].includes(work.state));

/** What a Git host out of reach leaves behind. */
const network =
  /git (?:transport|fetch) failed|branch protection|did not answer|HTTP (?:408|429|5\d\d)|ECONNRESET|ETIMEDOUT|could not resolve host|timed out|connection reset/i;
const nextStep = /, then retry$|\. (?:Choose|Retry) /;

/** @param {any} e - Failed entry
 * @param {string} text - What went wrong
 * @returns {string} What to do about it, unless the text already says so */
const adviceOn = (e, text) => {
  if (nextStep.test(text)) {
    return '';
  }
  return e.needsPerson && network.test(text)
    ? ' Retry when the Git host answers again.'
    : ' Open its log, then retry or remove it.';
};

const reviewRefusal =
  /^(?:Repair attempts exhausted\. )?(?:The lightweight review rejected|What would land differs from the reviewed change)/u;

/** @param {string} [reason] - Stored reason
 * @returns {boolean} Whether a new review or a fix is required */
export const isReviewRefusal = reason => reviewRefusal.test(bareReason(reason));

/** Unknown failures get a next step too. Once there is a fix, its state says what
 * to do.
 * @param {any} e - Failed entry
 * @returns {string} What went wrong and one thing to do */
const failedReason = e => {
  const text = bareReason(e.reason) || 'It failed without a reason';
  if (reviewRefusal.test(text)) {
    return text;
  }
  const known = translate(failures, text);
  if (['fix', 'fixReview'].includes(e.work?.kind)) {
    return known?.split(/(?<=\.) (?=[A-Z])/)[0] ?? text;
  }
  const plain = text.replace(/[.\s]+$/, '');
  return known ?? `${plain}.${adviceOn(e, plain)}`;
};

/** @param {string} [reason] - Stored reason of a retirement or refusal
 * @returns {string} Why the queue does not have the work, to follow a colon */
export const dropReason = reason => {
  const text = bareReason(reason);
  return translate(drops, text) ?? text;
};

/** @param {any} e - Queue entry
 * @param {Map<string,any>} entries - The lane by ID
 * @returns {string} What a waiting entry waits for */
const waitReason = (e, entries) => {
  const missing = (e.depends ?? []).filter(
    (/** @type {string} */ id) =>
      !['landed', 'landed-equivalent'].includes(entries.get(id)?.state)
  );
  if (missing.length) {
    const names = missing.map(
      (/** @type {string} */ id) => entries.get(id)?.title ?? id
    );
    return `Waits for ${names.join(', ')}`;
  }
  if (e.paused) {
    return 'The queue is paused';
  }
  return e.queuedBehind
    ? `Behind ${plural(e.queuedBehind, 'other entry', 'other entries')}`
    : 'Next up';
};

/** @param {any} e - Entry that has not retired
 * @returns {string|undefined} What the queue does with it now. Its job says so itself */
const stepReason = e => {
  if (e.stackedOn && !e.leader) {
    return;
  }
  if (e.state === 'repairing' && e.work) {
    return bareReason(e.gate?.failure ?? e.reason);
  }
  const step = /** @type {Record<string,string>} */ ({
    rebasing: `Rebuilding on ${e.target}`,
    checking: 'Running checks',
    approved: 'Approved, about to land',
    landing: `Updating ${e.target}`,
    repairing:
      e.gate?.stage === 'reviewing'
        ? 'Reviewing the check repair'
        : 'Repairing failed checks',
  })[e.state];
  return step && (e.work ? '' : step);
};

/** Waits whose stored reason says more than the state of the entry. */
const checkWait =
  /^(?:The standing approval|The orchestrator|Waiting for successful GitHub checks)/;

/** @param {any} e - Entry that waits for a person
 * @returns {string} Who or what it waits for */
const decisionReason = e =>
  checkWait.test(e.reason ?? '')
    ? plainReason(e.reason)
    : (e.landingDenied ??
      e.short ??
      e.grantReason ??
      'Waiting for an owner to approve landing');

/** @param {any} e - Entry that has not retired
 * @param {Map<string,any>} [entries] - The lane by ID
 * @returns {string} What happens now or what went wrong */
export const statusReason = (e, entries = new Map()) => {
  if (['unknown: verify', 'needs verification'].includes(e.state)) {
    return 'The queue could not tell whether this landed. Check the remote history before anything else lands.';
  }
  if (e.reason?.startsWith('Required check not reported for ')) {
    return plainReason(e.reason);
  }
  if (e.state === 'needs decision') {
    return decisionReason(e);
  }
  if (e.state === 'failed') {
    return failedReason(e);
  }
  return (
    stepReason(e) ?? (e.reason ? plainReason(e.reason) : waitReason(e, entries))
  );
};
/** @param {string} text - Plain reason shown in full in the tooltip
 * @returns {string} One line describing the state */
export const reasonSummary = text =>
  text
    .replace(
      /^(?:Repair attempts exhausted\. )?The lightweight review rejected the result in /u,
      'Lightweight review rejected '
    )
    .split(/\. (?=[A-Z])/u, 1)[0];

/** Audit actions that retire an entry, by the state they leave.
 * @type {Record<string,string>} */
export const retiringActions = {
  landed: 'merge.landed',
  'landed-equivalent': 'merge.landed-equivalent',
  removed: 'merge.remove',
  retired: 'merge.retired',
  superseded: 'merge.superseded',
};

/** The latest retirement of each entry. A job can leave a queue several times.
 * @param {any[]} audit - Audit entries, newest first
 * @param {any} lane - Queue
 * @returns {Map<string,{at:number,actor:string,personId?:string}>} Records by entry ID */
export const retirements = (audit, lane) => {
  const latest = new Map();
  for (const row of audit) {
    const key = `${row.action} ${row.target}`;
    if ((row.data?.base ?? lane.base) === lane.base && !latest.has(key)) {
      latest.set(key, row);
    }
  }
  const found = new Map();
  for (const { id, state } of lane.entries) {
    const row = latest.get(`${retiringActions[state]} ${id}`);
    if (row) {
      const { at, actor, actorPersonId: personId } = row;
      found.set(id, { at, actor, personId });
    }
  }
  return found;
};

/** Newest first. Older entries have neither an audit record nor a stored time,
 * so the review is the closest one known.
 * @param {any[]} entries - Retired entries
 * @param {ReturnType<typeof retirements>} records - When they retired
 * @returns {any[]} Sorted copy */
export const newestFirst = (entries, records) => {
  /**
   * @param {any} e - Retired entry
   * @returns {number} The saved timestamp for an entry, falling back to zero.
   */
  const at = e => records.get(e.id)?.at ?? e.leftAt ?? e.reviewedAt ?? 0;
  return entries.toSorted((a, b) => at(b) - at(a));
};

/** @param {any} e - Retired entry
 * @returns {{label:string,tone:Tone,why:string}} Outcome, before who and when.
 * `By` goes on with the person or the replacement. */
export const retirement = e => {
  switch (e.state) {
    case 'landed':
      return { label: 'Landed', tone: 'ok', why: `Pushed to ${e.target}` };
    case 'landed-equivalent':
      return {
        label: 'Already landed',
        tone: 'ok',
        why: `Already on ${e.target}`,
      };
    case 'superseded':
      return { label: 'Replaced', tone: 'neutral', why: 'By' };
    case 'removed':
      return { label: 'Removed', tone: 'neutral', why: 'By' };
    default: {
      const why = dropReason(e.reason);
      return {
        label: 'Removed',
        tone: 'neutral',
        why: `By the queue${why ? `: ${why}` : ''}`,
      };
    }
  }
};
