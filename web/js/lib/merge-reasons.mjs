import { plural } from './format.mjs';

const unconfirmed =
  'This change may already be on the target, but the queue could not confirm it. Check the target, then remove the entry or queue a fix.';
const moving =
  'The target branch kept moving. Retry when fewer changes land on it.';
const candidate =
  'The integration branch kept changing. Retry to build a new one.';
const checksLost = 'The checks reported no result. Retry to run them again.';

/** Stored failures, including texts that earlier releases left on entries.
 * @type {[RegExp, string][]} */
const failures = [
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
    /^New failures in checks (\d+)$/,
    'New failures in check $1. Open the candidate log, then queue a fix.',
  ],
  [
    /^New failures in checks (.+)/,
    'New failures in checks $1. Open the candidate log, then queue a fix.',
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
  [/^Required CI failed: /, 'Required CI failed. Failed: '],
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
  [/^BLOCKER\b:?\s*/, 'The integration agent stopped: '],
  [/^Integration failed$/, 'The integration failed. Open its log.'],
];

/** Why the queue itself dropped an entry.
 * @type {[RegExp, string][]} */
const drops = [
  [/^Review no longer covers this head/, 'the work changed after its review'],
  [/^Review older than (\d+) days/, 'its review was older than $1 days'],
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
    'its latest review does not approve this commit',
  ],
  [
    /^Expected pushed work from this remote/,
    'its branch is not pushed to this repository',
  ],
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

/** @param {string} [reason] - Stored reason of a retirement
 * @returns {string} Why the queue dropped the entry, to follow a colon */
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
 * @param {Map<string,any>} [entries] - The lane by ID
 * @returns {string} What happens now or what went wrong */
export const statusReason = (e, entries = new Map()) => {
  if (['unknown: verify', 'needs verification'].includes(e.state)) {
    return 'The queue could not tell whether this landed. Check the remote history before anything else lands.';
  }
  if (e.state === 'needs decision') {
    return 'Waiting for an owner to approve landing';
  }
  const steps = /** @type {Record<string,string>} */ ({
    rebasing: `Rebuilding on ${e.target}`,
    checking: 'Running checks',
    approved: 'Approved, about to land',
    landing: `Updating ${e.target}`,
    repairing:
      e.gate?.stage === 'reviewing'
        ? 'Reviewing the check repair'
        : 'Repairing failed checks',
  });
  if (steps[e.state] && (!e.stackedOn || e.leader)) {
    return steps[e.state];
  }
  return e.reason ? plainReason(e.reason) : waitReason(e, entries);
};

/** Audit actions that retire an entry, by the state they leave. The queue
 * records none for work it finds on the target.
 * @type {Record<string,string>} */
export const retiringActions = {
  landed: 'merge.landed',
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
  return new Map(
    lane.entries.flatMap((/** @type {any} */ e) => {
      const row = latest.get(`${retiringActions[e.state]} ${e.id}`);
      return row
        ? [
            [
              e.id,
              { at: row.at, actor: row.actor, personId: row.actorPersonId },
            ],
          ]
        : [];
    })
  );
};

/** Newest first. Without a recorded time the review is the closest one known.
 * @param {any[]} entries - Retired entries
 * @param {ReturnType<typeof retirements>} records - When they retired
 * @returns {any[]} Sorted copy */
export const newestFirst = (entries, records) => {
  /** @param {any} e - Retired entry */
  const at = e => records.get(e.id)?.at ?? e.reviewedAt ?? 0;
  return entries.toSorted((a, b) => at(b) - at(a));
};

/** @param {any} e - Retired entry
 * @returns {{label:string,tone:import('../types.d.ts').Tone,why:string}} Outcome, before who and when.
 * `By` goes on with the person or the replacement. */
export const retirement = e => {
  switch (e.state) {
    case 'landed':
      return { label: 'Landed', tone: 'ok', why: `Pushed to ${e.target}` };
    case 'landed-equivalent':
      return {
        label: 'Already landed',
        tone: 'ok',
        why: `${e.target} already had this change`,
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
