import { ALERT_VIEWS, endAlerts } from '../alert-lifecycle.mjs';
import { reviewGrants } from '../decisions.mjs';
import { toJob } from '../job-model.mjs';
import { lockJob } from '../queue/rows.mjs';
import { fromJson, sqlList } from '../utils.mjs';
import { landedAt } from './followup-work.mjs';
import { transition, withdrawOwnerRequest } from './state.mjs';

/** @import {Row} from '#store/types.d.ts' */
/** @import {Deps,Series} from './autopilot.mjs' */
/** @typedef {{id:string,projectId:string,branches:string[],head:string}} Site Commit of a loop, by its first job, and the branches the loop itself writes to */
/** @typedef {(sites:Site[])=>Promise<Set<string>>} Inspect Finds the loops whose change is on their target */
/** @typedef {{root:Row,data:Series,rounds:Row[],since:number,again:boolean}} Loop A loop with its jobs, when the last of them was queued, and whether somebody asked for another review of approved work */
/** @typedef {'landed'|'superseded'|'review cancelled'|'cancelled'} Outcome */

/** Nobody works on these. A new job can stand in for the first group. */
const broken = ['fix failed', 'review cancelled', 'stuck', 'blocked'];
const halted = [...broken, 'needs owner', 'needs owner decision', 'paused'];
/** These loops are over, but their last alert can still be open. */
const over = ['approved', 'stopped', 'superseded'];
const landedReason = 'The work is on its target branch.';
/** Why the alert of such a loop closes. */
const reasons = {
  landed: landedReason,
  superseded: 'Another job took over the work.',
  cancelled: 'Cancelled on purpose',
};

/** @param {Deps} deps - Services
 * @returns {Promise<Row[]>} Loops that wait for a person, or whose alert does */
async function waitingLoops({ store }) {
  const rows = await store.all(
    `SELECT * FROM jobs WHERE review_status IN ${sqlList(halted)} OR
     (review_status IN ${sqlList(over)} AND id IN (
       SELECT subject_id FROM events WHERE ${ALERT_VIEWS.open} AND subject_kind='job'
     )) ORDER BY id`,
    [...halted, ...over]
  );
  return rows;
}

/** @param {Deps} deps - Services
 * @param {Row[]} roots - Loops
 * @returns {Promise<Loop[]>} The same loops with their jobs */
async function withRounds({ store }, roots) {
  const ids = roots.map(row => String(row.id));
  const list = sqlList(ids);
  const jobs = await store.all(
    `SELECT id, review_root, kind, state, branch, metadata, created_at FROM jobs
     WHERE id IN ${list} OR review_root IN ${list} ORDER BY created_at, id`,
    [...ids, ...ids]
  );
  const groups = Map.groupBy(jobs, row => String(row.review_root ?? row.id));
  return roots.map(root => {
    const members = groups.get(String(root.id)) ?? [];
    /** @type {Series} */
    const data = fromJson(root.review_data, { workId: root.id, history: [] });
    const last = data.history.at(-1);
    const settled =
      root.review_status === 'approved' ||
      (last?.verdict === 'APPROVED' && last.reviewId === data.reviewId);
    return {
      root,
      data,
      again:
        !settled && data.history.some(round => round.verdict === 'APPROVED'),
      rounds: members.filter(row => row.kind !== 'review'),
      since: Math.max(...members.map(row => Number(row.created_at))),
    };
  });
}

/** Find the jobs somebody queued to do or continue the work of another one.
 * @param {Deps} deps - Services
 * @param {Loop[]} loops - Loops
 * @returns {Promise<Map<string,number>>} When, by the job they stand in for */
async function replacements({ store }, loops) {
  const ids = loops.flatMap(({ rounds }) => rounds.map(row => String(row.id)));
  if (!ids.length) {
    return new Map();
  }
  const rows = await store.all(
    `SELECT r.related_id, MAX(j.created_at) AS at FROM job_relations r
     JOIN jobs j ON j.id=r.job_id
     WHERE r.relation IN ('rerunOf','fixOf') AND r.related_id IN ${sqlList(ids)}
     AND j.kind='agent' AND j.review_root IS NULL AND j.state NOT IN ('failed','cancelled')
     GROUP BY r.related_id`,
    ids
  );
  return new Map(rows.map(row => [String(row.related_id), Number(row.at)]));
}

/** Find the loops a person ended. Earlier releases raised an alert about that.
 * @param {Deps} deps - Services
 * @param {Loop[]} loops - Loops
 * @returns {Promise<Set<string>>} Their first jobs */
async function endedOnPurpose(deps, loops) {
  const ids = loops
    .filter(({ root }) => root.review_status === 'stopped')
    .map(({ root }) => String(root.id));
  const ended = new Set();
  if (!ids.length) {
    return ended;
  }
  const questions = await deps.store.all(
    `SELECT job_id, state, decided_by FROM approvals
     WHERE kind='approval' AND job_id IN ${sqlList(ids)} ORDER BY created_at, id`,
    ids
  );
  const last = new Map(questions.map(row => [row.job_id, row]));
  for (const id of ids) {
    const { state, decided_by: by } = last.get(id) ?? {};
    const { cancelled } = await reviewGrants(deps, id);
    // The daemon also withdraws a question that lost its point.
    const withdrawn = state === 'cancelled' && by !== 'review-autopilot';
    if (cancelled || state === 'denied' || withdrawn) {
      ended.add(id);
    }
  }
  return ended;
}

/** @param {Loop} loop - Waiting loop
 * @param {{landed:Map<string,number>,replaced:Map<string,number>,ended:Set<string>}} known - What the queue, later jobs and the owner say
 * @returns {Outcome|undefined} Nothing while a person still has to act */
function outcomeOf(
  { root, data, rounds, since, again },
  { landed, replaced, ended }
) {
  /** @param {Map<string,number>} times - When something happened to a job */
  const later = times =>
    rounds.some(row => (times.get(String(row.id)) ?? 0) >= since);
  const merged = rounds.some(
    row => fromJson(row.metadata, {}).pullRequest?.state === 'merged'
  );
  if (later(landed) || (merged && !again)) {
    return 'landed';
  }
  if (
    [...broken, 'stopped', 'superseded'].includes(root.review_status) &&
    later(replaced)
  ) {
    return 'superseded';
  }
  if (ended.has(String(root.id))) {
    return 'cancelled';
  }
  const work = rounds.find(row => row.id === data.workId);
  // Earlier releases took a cancelled fix for a failed one.
  if (root.review_status === 'fix failed' && work?.state === 'cancelled') {
    return 'review cancelled';
  }
}

/** @param {Row} row - Job of a loop
 * @returns {string[]} Branches it pushes to */
function writtenBy(row) {
  const { fixBranch, mergeBranch } = fromJson(row.metadata, {});
  return [row.branch, fixBranch, mergeBranch].filter(Boolean);
}

/** @param {Loop} loop - Waiting loop
 * @returns {Site|undefined} Its last commit, if it changed anything */
function siteOf({ root, rounds }) {
  const last = rounds.findLast(row => fromJson(row.metadata, {}).commit);
  const { commit, baseCommit } = fromJson(last?.metadata, {});
  if (!commit || commit === baseCommit) {
    return;
  }
  return {
    id: String(root.id),
    projectId: String(root.project_id),
    branches: [...new Set(rounds.flatMap(writtenBy))],
    head: commit,
  };
}

/** @param {Deps} deps - Transaction
 * @param {Loop} loop - Loop as judged
 * @param {Outcome} outcome - What became of it */
async function end(deps, { root }, outcome) {
  const { review_status: before } = root;
  if (outcome !== 'review cancelled' && over.includes(before)) {
    await endAlerts(
      deps,
      { kind: 'review.autopilot', jobId: root.id, status: before },
      reasons[outcome]
    );
    return;
  }
  const row = await lockJob(deps, String(root.id));
  if (
    row.review_status !== root.review_status ||
    row.review_data !== root.review_data
  ) {
    return;
  }
  /** @type {Series} */
  const data = fromJson(row.review_data, { workId: row.id, history: [] });
  if (outcome !== 'review cancelled') {
    await withdrawOwnerRequest(deps, data);
    delete data.pausedFrom;
    delete data.reason;
  }
  if (outcome === 'landed') {
    data.reason = landedReason;
    data.landed = true;
  }
  const status = outcome === 'landed' ? 'stopped' : outcome;
  await transition(deps, toJob(row), status, { data });
}

/** End the loops whose work is done, so neither they nor their alerts wait for
 * anybody.
 * @param {Deps} deps - Services
 * @param {Inspect} inspect - Reads the target branches */
export async function endFinishedLoops(deps, inspect) {
  const roots = await waitingLoops(deps);
  if (!roots.length) {
    return;
  }
  const loops = await withRounds(deps, roots);
  const ids = loops.flatMap(({ rounds }) => rounds.map(row => String(row.id)));
  const landed = await landedAt(deps, ids);
  const replaced = await replacements(deps, loops);
  const ended = await endedOnPurpose(deps, loops);
  const outcomes = new Map(
    loops.map(loop => [loop, outcomeOf(loop, { landed, replaced, ended })])
  );
  // The findings of a review that came after the landing still matter. Git
  // cannot tell when the work got there, but the queue can.
  const open = loops.filter(
    loop =>
      [undefined, 'review cancelled'].includes(outcomes.get(loop)) &&
      !loop.again &&
      !loop.rounds.some(row => landed.has(String(row.id)))
  );
  const found = await inspect(open.flatMap(loop => siteOf(loop) ?? []));
  for (const loop of loops) {
    const there = found.has(String(loop.root.id));
    const outcome = there ? 'landed' : outcomes.get(loop);
    if (outcome) {
      await deps.tx.run(() => end(deps, loop, outcome));
    }
  }
}
