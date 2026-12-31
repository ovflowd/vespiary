import { fromJson, toJson } from '#store/columns.mjs';
import { sqlList } from '#store/sql.mjs';

import { ALERT_VIEWS, endAlerts } from '../alert-lifecycle.mjs';
import { reviewGrants } from '../decisions.mjs';
import { toJob } from '../job-model.mjs';
import { lockJob } from '../queue/rows.mjs';
import { fileRemaining, hasUnfiledFindings } from './followup-filing.mjs';
import { loopQueue, pullLanded } from './followup-work.mjs';
import { recovery } from './loop-replaced.mjs';
import { manualCutoff, transition, withdrawOwnerRequest } from './state.mjs';

/** @import {Row} from '#store/types.d.ts' */
/** @import {Deps,Series} from './autopilot.mjs' */
/** @typedef {{id:string,workId?:string,projectId:string,branches:string[],head:string}} Site Commit of a loop, by its first job, and the branches the loop itself writes to */
/** @typedef {(sites:Site[],stale:Set<string>)=>Promise<Set<string>>} Inspect Finds the loops whose change is on their target */
/** @typedef {{root:Row,data:Series,rounds:Row[],since:number,again:boolean}} Loop A loop with its jobs, when the last of them was queued, and whether somebody asked for another review of approved work */
/** @typedef {'reviewed'|'queued'|'landed'|'superseded'|'review cancelled'|'cancelled'|'unchanged'} Outcome */

/** Nobody works on these. A new job can stand in for the first group. */
const broken = ['fix failed', 'review cancelled', 'stuck', 'blocked'];
const halted = [...broken, 'needs owner', 'needs owner decision', 'paused'];
/** These loops are over, but their last alert can still be open. */
const over = ['approved', 'stopped', 'superseded'];
const landedReason = 'The work is on its target branch.';
const recoverableFailure =
  /^Review (?:infrastructure failed after two retries|setup failed after two retries\. The lockfile fix also failed\.)/;
/** Why the alert of such a loop closes. */
const reasons = {
  landed: landedReason,
  reviewed: 'A later review approved this commit.',
  queued: 'This commit entered the merge queue.',
  unchanged: 'The job made no changes.',
  superseded: 'Another job took over the work.',
  cancelled: 'Cancelled on purpose',
};

/** @param {Deps} deps - Services
 * @returns {Promise<Row[]>} Loops that wait for a person, or whose alert does */
async function waitingLoops({ store }) {
  const outcomes =
    store.driver === 'postgres'
      ? 'json_each(CAST(f.review_outcomes AS json))'
      : 'json_each(f.review_outcomes)';
  const rows = await store.all(
    `SELECT * FROM jobs WHERE review_status IN ${sqlList(halted)} OR
     (review_status IN ${sqlList(over)} AND id IN (
       SELECT subject_id FROM events WHERE ${ALERT_VIEWS.open} AND subject_kind='job'
     )) OR (review_status='approved' AND id IN (
       SELECT verdict.key FROM review_followups f CROSS JOIN ${outcomes} AS verdict
       WHERE f.duplicate=0 AND f.dismissed_at IS NULL AND f.issue_url IS NULL AND f.export_started_at IS NULL
       AND verdict.value->>'status'='fixed'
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
    `SELECT id, project_id, review_root, kind, state, branch, metadata, created_at FROM jobs
     WHERE id IN ${list} OR review_root IN ${list} ORDER BY created_at, id`,
    [...ids, ...ids]
  );
  const groups = Map.groupBy(jobs, row => String(row.review_root ?? row.id));
  return roots.map(root => {
    const members = groups.get(String(root.id)) ?? [];
    /** @type {Series} */
    const data = fromJson(root.review_data, { workId: root.id, history: [] });
    data.history ??= [];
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
    `WITH RECURSIVE replacements(related_id,job_id) AS (
       SELECT related_id,job_id FROM job_relations
       WHERE relation IN ('rerunOf','retryOf','fixOf') AND related_id IN ${sqlList(ids)}
       UNION
       SELECT a.related_id,r.job_id FROM replacements a JOIN job_relations r ON r.related_id=a.job_id
       WHERE r.relation IN ('rerunOf','retryOf')
     )
     SELECT r.related_id, MAX(j.created_at) AS at FROM replacements r
     JOIN jobs j ON j.id=r.job_id
     JOIN jobs original ON original.id=r.related_id AND original.project_id=j.project_id
     WHERE j.kind='agent' AND j.review_root IS NULL AND j.followup_wait_for IS NULL
       AND j.state NOT IN ('failed','cancelled','parked')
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
  /**
   * @param {Map<string,number>} times - When something happened to a job
   * @returns {boolean} Whether any round has a time since the cutoff.
   */
  const later = times =>
    rounds.some(row => (times.get(String(row.id)) ?? 0) >= since);
  if (later(landed) || (!again && rounds.some(pullLanded))) {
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
  if (
    broken.includes(root.review_status) &&
    !again &&
    !data.history.some(
      round =>
        round.blockers?.length || round.minors?.length || round.findings?.length
    ) &&
    rounds.length &&
    rounds.every(unchanged)
  ) {
    return 'unchanged';
  }
  const work = rounds.find(row => row.id === data.workId);
  // Earlier releases took a cancelled fix for a failed one.
  if (root.review_status === 'fix failed' && work?.state === 'cancelled') {
    return 'review cancelled';
  }
}

/**
 * @param {Row} row - Completed work with no new commit
 * @returns {boolean} Whether the run ended without changing anything.
 */
function unchanged(row) {
  const { commit, baseCommit, committed } = fromJson(row.metadata, {});
  return (
    ['failed', 'cancelled', 'succeeded'].includes(row.state) &&
    // A job whose work could not be committed records neither.
    (commit ? !committed && commit === baseCommit : committed === false)
  );
}

/** @param {Row} row - Job of a loop
 * @returns {string[]} Branches it pushes to */
function writtenBy(row) {
  const { fixBranch, mergeBranch } = fromJson(row.metadata, {});
  return [row.branch, fixBranch, mergeBranch].filter(Boolean);
}

/** @param {Loop} loop - Waiting loop
 * @returns {Site|undefined} Its last commit, if it changed anything */
function siteOf({ root, rounds, data }) {
  const last = rounds.findLast(row => {
    const { commit, baseCommit } = fromJson(row.metadata, {});
    return commit && commit !== baseCommit;
  });
  const commit = data.approvedSha ?? fromJson(last?.metadata, {}).commit;
  if (!commit || commit === data.landedHead) {
    return;
  }
  return {
    id: String(root.id),
    ...(last && last.id !== root.id && { workId: String(last.id) }),
    projectId: String(root.project_id),
    branches: [...new Set(rounds.flatMap(writtenBy))],
    head: commit,
  };
}

/** @param {Series} data - Series that ends
 * @param {Outcome} outcome - What became of it */
function explain(data, outcome) {
  if (outcome === 'landed') {
    data.reason = landedReason;
    data.landed = true;
  }
  if (['unchanged', 'reviewed', 'queued'].includes(outcome)) {
    data.reason = reasons[/** @type {keyof typeof reasons} */ (outcome)];
  }
}

/** Keep the manual review eligible for landing after the loop stops.
 * @param {Deps} deps - Transaction
 * @param {unknown} id - Loop root
 * @param {boolean} recovered - Whether a manual review replaced the loop
 * @returns {Promise<number|null|undefined>} Cutoff to keep */
async function keptCutoff(deps, id, recovered) {
  if (recovered) {
    return manualCutoff(deps, String(id));
  }
}

/** Close the alert of a finished loop, keeping the landed commit if seen.
 * @param {Deps} deps - Transaction
 * @param {Row} root - Finished loop
 * @param {Outcome} outcome - What became of it
 * @param {Series|''|undefined} data - Series to save */
async function settleOver(deps, root, outcome, data) {
  if (data) {
    await deps.store.run('UPDATE jobs SET review_data=? WHERE id=?', [
      toJson(data),
      root.id,
    ]);
  }
  await endAlerts(
    deps,
    {
      kind: 'review.autopilot',
      jobId: String(root.id),
      status: String(root.review_status),
    },
    reasons[/** @type {keyof typeof reasons} */ (outcome)]
  );
}

/** @param {Deps} deps - Transaction
 * @param {Loop} loop - Loop as judged
 * @param {Outcome} outcome - What became of it
 * @param {string} [landedHead] - Exact commit observed on the target */
async function end(deps, { root }, outcome, landedHead) {
  const { review_status: before } = root;
  const row = await lockJob(deps, String(root.id));
  if (
    row.review_status !== root.review_status ||
    toJson(row.review_data) !== toJson(root.review_data)
  ) {
    return;
  }
  /** @type {Series} */
  const data = fromJson(row.review_data, { workId: row.id, history: [] });
  if (landedHead) {
    data.landedHead = landedHead;
  }
  if (outcome !== 'review cancelled' && over.includes(before)) {
    await settleOver(deps, root, outcome, landedHead && data);
    return;
  }
  data.history ??= [];
  if (outcome !== 'review cancelled') {
    await withdrawOwnerRequest(deps, data);
    delete data.pausedFrom;
    delete data.reason;
  }
  const recovered = outcome === 'reviewed' || outcome === 'queued';
  if (outcome === 'reviewed') {
    await settleOver(deps, root, outcome, undefined);
  }
  explain(data, outcome);
  if (outcome === 'landed' || outcome === 'superseded') {
    await preserveFindings(deps, row, data, outcome);
  }
  const cutoff = await keptCutoff(deps, row.id, recovered);
  const status = ['landed', 'unchanged', 'queued', 'reviewed'].includes(outcome)
    ? 'stopped'
    : outcome;
  await transition(deps, toJob(row), status, { data, cutoff });
}

/** Older reviews only have text, so point back to their report without
 * quoting private findings or implying that landing fixed them.
 * @param {Deps} deps - Transaction
 * @param {Row} row - Locked root
 * @param {Series} data - Review history
 * @param {'landed'|'superseded'} outcome - Why the loop ended */
async function preserveFindings(deps, row, data, outcome) {
  if (
    outcome === 'landed' &&
    data.history.some(round => round.findings?.length)
  ) {
    const project = await deps.projects.get(row.project_id, { idOnly: true });
    await fileRemaining({ deps, root: toJob(row), project, data });
  }
  if (hasUnfiledFindings(data.history)) {
    await deps.tx.append(
      'alert',
      { kind: 'job', id: row.id },
      {
        kind: 'review.findings',
        level: 'warn',
        subjectTitle: row.title,
        jobId: row.id,
        projectId: row.project_id,
        text: `${reasons[outcome]} Check the review history for unresolved findings.`,
        cta: 'Review',
      }
    );
  }
}

/** End the loops whose work is done, so neither they nor their alerts wait for
 * anybody.
 * @param {Deps} deps - Services
 * @param {Inspect} inspect - Reads the target branches
 * @param {(row:Row,stale:boolean)=>Promise<void>} recover - Recheck a failed review under lock */
export async function endFinishedLoops(deps, inspect, recover) {
  const roots = await waitingLoops(deps);
  if (!roots.length) {
    return;
  }
  const loops = await withRounds(deps, roots);
  const ids = loops.flatMap(({ rounds }) => rounds.map(row => String(row.id)));
  const { landed, heads } = await loopQueue(deps, ids);
  const replaced = await replacements(deps, loops);
  const ended = await endedOnPurpose(deps, loops);
  const outcomes = new Map(
    loops.map(loop => [loop, outcomeOf(loop, { landed, replaced, ended })])
  );
  for (const loop of loops) {
    if (loop.root.review_status === 'stuck' && !outcomes.get(loop)) {
      const recovered = await recovery(deps, loop, heads);
      outcomes.set(loop, recovered);
    }
  }
  // The findings of a review that came after the landing still matter. Git
  // cannot tell when the work got there, but the queue can.
  const open = new Set(
    loops.filter(
      loop =>
        [undefined, 'review cancelled'].includes(outcomes.get(loop)) &&
        !loop.again &&
        !loop.rounds.some(row => landed.has(String(row.id)))
    )
  );
  // A clone can be unavailable. Finish known outcomes independently.
  for (const [loop, outcome] of outcomes) {
    if (outcome && !open.has(loop)) {
      await deps.tx.run(() => end(deps, loop, outcome));
    }
  }
  const sites = [...open].flatMap(loop => siteOf(loop) ?? []);
  const stale = new Set();
  const found = await inspect(sites, stale);
  const landedHeads = new Map(
    sites.filter(({ id }) => found.has(id)).map(({ id, head }) => [id, head])
  );
  for (const loop of open) {
    const head = landedHeads.get(String(loop.root.id));
    const outcome = head ? 'landed' : outcomes.get(loop);
    if (outcome) {
      await deps.tx.run(() => end(deps, loop, outcome, head));
    } else if (canRecover(loop, stale.has(loop.root.id))) {
      try {
        await recover(loop.root, stale.has(loop.root.id));
      } catch (err) {
        deps.log.warn({ err, jobId: loop.root.id }, 'Could not retry a review');
      }
    }
  }
}

/** @param {Loop} loop - A series which upkeep did not close
 * @param {boolean} stale - Git confirmed a conflict
 * @returns {boolean} Whether to try recovery under lock */
function canRecover({ root, data }, stale) {
  return (
    root.review_status === 'stuck' &&
    (!data.recoveryTried || stale) &&
    recoverableFailure.test(data.reason ?? '')
  );
}
