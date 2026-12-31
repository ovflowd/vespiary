import { cutText } from '#core/text.mjs';

import { WORK_TRIES } from '../constants.mjs';

/** @import {Finding} from '#src/review/contract.mjs' */
/** @import {Store} from '#store/types.d.ts' */

/** Actor of everything the daemon closes or queues by itself. */
export const KEEPER = 'vespiary';

/** Rule of a failed check the reviewed change did not cause. */
export const KNOWN_CHECK = 'known-check';

/** Rule of a blocker that triage or the owner let through. */
export const TRIAGED = 'triaged-release';

/** Rule of a flaky or slow test, as landed work showed it. */
export const LEARNED = 'learned';

/** Rules of a bug noticed outside a review, by how far it may be acted on.
 * One reported by somebody who may not start work waits for a person, one
 * from a job waits for somebody to queue it, and the daemon takes the rest. */
export const OUTSIDE = 'outside-report';
export const JOB_NOTICED = 'noticed-by-job';
export const NOTICED = 'noticed';
export const filedRules = [OUTSIDE, JOB_NOTICED, NOTICED];

export const severities = ['critical', 'high', 'medium', 'low'];

/** Columns of a record that opens again. An exported one finds its issue
 * again by the marker in it. */
export const REOPENED = {
  dismissed_at: null,
  dismissed_by: null,
  dismissal_reason: null,
  unlanded: 0,
  job_id: null,
  evidence: null,
  issue_url: null,
  export_started_at: null,
};

/** Security, data loss and upgrades: age never closes these. */
const guarded = ['access-control', 'data-loss', 'draft-loss', 'upgrade-break'];
const reportOnly = new Set(['ux-polish', 'test-gap', 'docs']);

/** @param {Pick<Finding,'severity'>} item - Finding
 * @returns {boolean} True for critical and high findings. */
const serious = item => ['critical', 'high'].includes(item.severity);

/** Only a defect somebody can hit is worth a record outside its report.
 * @param {Pick<Finding,'class'|'severity'|'reachable'>} item - Finding that did not block
 * @returns {boolean} Whether the list takes it */
export const worthFiling = item =>
  item.severity !== 'low' &&
  !reportOnly.has(item.class) &&
  item.reachable !== 'theoretical';

/** @param {Pick<Finding,'class'|'severity'>} item - Finding
 * @returns {boolean} Whether an unseen finding may be dropped with age. */
export const mayExpire = item =>
  !serious(item) && !guarded.includes(item.class);

const labels = /** @type {Record<string,string>} */ ({
  'access-control': 'security',
  'data-loss': 'data loss',
  'draft-loss': 'lost draft',
  'upgrade-break': 'upgrade',
});

/** Say what a person has to decide, or null when agents can carry on.
 * @param {Finding} item - Open finding
 * @param {string|null} question - Asked by an agent
 * @param {number} tries - Fix jobs that ran and left it in place
 * @param {string} [rule] - Why it was filed
 * @returns {string|null} One sentence */
export function decisionFor(item, question, tries, rule) {
  if (question) {
    return `An agent asks: ${question}`;
  }
  if (tries >= WORK_TRIES) {
    return `Vespiary tried to fix it ${tries} times and it is still there. Fix it with a note of your own, or dismiss it.`;
  }
  if (rule === OUTSIDE) {
    return 'It may come from somebody who may not start work here. Fix it with an agent, or dismiss it.';
  }
  return serious(item) && guarded.includes(item.class)
    ? `A ${item.severity}-severity ${labels[item.class]} problem. Fix it now or accept it.`
    : null;
}

/** The finding column is text on both drivers.
 * @param {Pick<Store,'driver'>} store - Database
 * @returns {string} The column as JSON */
export const findingJson = store =>
  store.driver === 'postgres' ? 'CAST(f.finding AS json)' : 'f.finding';

const open =
  'f.dismissed_at IS NULL AND f.job_id IS NULL AND f.issue_url IS NULL';
/** @param {readonly string[]} values - Constants of this module
 * @returns {string} Comma-separated SQL string literals. */
const quoted = values => values.map(value => `'${value}'`).join(',');

/** @typedef {'person'|'agents'|'checks'} Audience */

/** Split the records the way `decisionFor` does, before paging.
 * @param {Pick<Store,'driver'>} store - Database
 * @returns {Record<Audience|'all',string>} One condition per part of the list */
export function audiences(store) {
  const json = findingJson(store);
  const decision = `(${open} AND (f.question IS NOT NULL OR f.tries>=${WORK_TRIES} OR f.reason='${OUTSIDE}' OR (
    ${json}->>'severity' IN ('critical','high') AND ${json}->>'class' IN (${quoted(guarded)}))))`;
  const all = `f.duplicate=0 AND f.reason<>'${KNOWN_CHECK}'`;
  return {
    all,
    person: `${all} AND ${decision}`,
    agents: `${all} AND NOT ${decision}`,
    checks: `f.duplicate=0 AND f.reason='${KNOWN_CHECK}'`,
  };
}

export { open as openCondition };

/** A job that quotes personal notes needs the marker of the work that read
 * them, and the marker goes when that work is deleted. */
export const quotable = `(f.private_context=0 OR EXISTS (
  SELECT 1 FROM job_personal_context c WHERE c.job_id IN (f.work_id, f.review_id)))`;

const outcomeLine =
  /^(?:[-*]\s+)?Follow-up ([a-f0-9]{12}) (fixed|already fixed|needs a person|open): (\S.*)$/;

/** How reports name a finding. It outlives rounds and work items.
 * @param {string} fingerprint - Finding id
 * @returns {string} The first twelve characters of the fingerprint. */
export const refOf = fingerprint => fingerprint.slice(0, 12);

/** Read what an agent says became of the follow-ups it was given. A finding
 * with contradictory lines counts as not answered.
 * @param {string} text - Report
 * @returns {Map<string,{status:string,detail:string}>} Outcome by reference */
export function followupOutcomes(text) {
  const outcomes = new Map();
  const unclear = new Set();
  for (const line of text.split(/\r?\n/)) {
    const [, ref, status, detail] =
      outcomeLine.exec(line.replaceAll(/[`*_]{1,2}(?=Follow-up)|\*\*/g, '')) ??
      [];
    if (!ref) {
      continue;
    }
    if (outcomes.has(ref) && outcomes.get(ref).status !== status) {
      unclear.add(ref);
    }
    outcomes.set(ref, { status, detail: cutText(detail.trim(), 500) });
  }
  for (const ref of unclear) {
    outcomes.delete(ref);
  }
  return outcomes;
}
