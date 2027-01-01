import { conflict, invalid } from '#core/errors.mjs';
import { isProofRun } from '#executor/integration-job.mjs';
import { reviewBase } from '#src/review/contract.mjs';
import { fromJson } from '#store/columns.mjs';
import { forUpdate } from '#store/sql.mjs';

import { workRoot } from '../decisions.mjs';
import { assertJobBranch, currentBranchRules } from '../job-branch.mjs';
import { toJob } from '../job-model.mjs';
import { startReview } from '../review/completion.mjs';
import { activeSeries, transition } from '../review/state.mjs';
import { holdsOnlyCopy } from './job-node.mjs';
import { wasApproved } from './own-review.mjs';
import { lockActiveSeries } from './review-stop.mjs';
import { lockJob } from './rows.mjs';
import { standInFor } from './stand-in.mjs';

/** @import { z } from 'zod' */
/** @import { Row } from '#store/types.d.ts' */
/** @import { Job, QueueDeps, ServiceDeps } from '../types.d.ts' */
/** @import { enqueueSchema } from './enqueue.mjs' */

/**
 * Resolves a review to the job it reviewed, within the same repository.
 *
 * @param {QueueDeps} deps - The store
 * @param {string} projectId - The resolved project
 * @param {string | null | undefined} parentId - The requested parent
 * @returns {Promise<Row | null | undefined>} The source job
 */
const parentWork = async ({ store }, projectId, parentId) => {
  if (!parentId) {
    return null;
  }
  let parent = await store.get('SELECT * FROM jobs WHERE id = ?', [parentId]);
  if (!parent) {
    throw invalid(`parent job ${parentId} not found`);
  }
  if (parent.project_id !== projectId) {
    return null;
  }
  while (parent?.kind === 'review' && parent.parent_id) {
    parent = await store.get(
      'SELECT * FROM jobs WHERE id = ? AND project_id = ?',
      [parent.parent_id, projectId]
    );
  }

  return parent;
};

/**
 * A check repair starts at the failing commit. A review from there would leave
 * out the change that failed.
 *
 * @param {Job} original - The job whose work continues
 * @returns {string | null | undefined} What its fix starts from
 */
export const fixBase = ({ baseRef, metadata }) =>
  metadata.repairFrom ? metadata.targetBranch : baseRef;

/**
 * Keeps the target base for the ancestry check at execution time.
 *
 * @param {z.output<typeof enqueueSchema>} data - Validated job options
 * @param {Job} original - The job whose work continues
 */
const recordFix = (data, original) => {
  data.parentId = original.id;
  data.metadata.fixOf = original.id;
  const { subjectBody, workSubject } = original.metadata;
  const message = typeof subjectBody === 'string' ? subjectBody : workSubject;
  data.metadata.workSubject =
    typeof message === 'string' ? message.split('\n', 1)[0] : original.title;
  data.metadata.fixBranch = original.branch;
  delete data.metadata.fixCommit;
  if (typeof original.metadata.commit === 'string') {
    data.metadata.fixCommit = original.metadata.commit;
  }
  if (data.branch === original.branch) {
    data.branch = null;
  }
  if (
    !data.baseRef ||
    data.baseRef === original.branch ||
    data.baseRef === original.metadata.commit
  ) {
    data.baseRef = fixBase(original);
  }
};

/** @param {QueueDeps} deps - Queue services
 * @param {Job | null | undefined} work - Parent work
 * @returns {Promise<string|null|undefined>} Start of the reviewed range */
async function pinnedReviewBase(deps, work) {
  if (!work) {
    return null;
  }
  const id = work.autopilot?.root;
  let root;
  if (id && id !== work.id && work.createdBy === 'review-autopilot') {
    root = await deps.store.get(
      'SELECT * FROM jobs WHERE id=? AND project_id=?',
      [id, work.projectId]
    );
  }
  return reviewBase(work, root ? toJob(root) : undefined);
}

/**
 * @param {QueueDeps} deps - Queue services
 * @param {z.output<typeof enqueueSchema>} data - Review options
 * @param {Job | null | undefined} work - Parent work
 */
const recordReview = async (deps, data, work) => {
  if (data.parentId) {
    if (data.mode === 'rw' || data.branch) {
      throw invalid(
        'Reviews with a parent are read-only (mode ro) and cannot specify an output branch'
      );
    }
    data.parentId = work?.id ?? data.parentId;
    const commit = work?.metadata.commit;
    const base = await pinnedReviewBase(deps, work);
    const reviewed = await wasApproved(deps, work, base);
    data.metadata.reviewBase = base;
    // A node reports where its checkout started. The reviewing node takes such
    // a start only if the target or an approval already has the commit.
    data.metadata.checkReviewBase = !reviewed;
    data.metadata.reviewCommit = typeof commit === 'string' ? commit : null;
    data.metadata.reviewBaseRef = work?.baseRef ?? null;
    if (work) {
      const { projectId } = work;
      const project = await deps.projects.get(projectId, { idOnly: true });
      const standIn = await standInFor(deps, project, work);
      data.metadata.reviewStandIn = standIn;
    }
    data.baseRef = typeof commit === 'string' ? commit : null;
  } else {
    data.baseRef ??= data.branch;
  }
};

/** Whichever job once made that branch.
 * @param {z.output<typeof enqueueSchema>} data - Validated job options
 * @param {string|null|undefined} defaultBranch - The project's
 * @returns {boolean} Whether its base is where the work goes, not work to
 * continue */
const namesTarget = (data, defaultBranch) =>
  Boolean(data.parent || data.followUpOf) || data.baseRef === defaultBranch;

/** @param {QueueDeps} deps - The store
 * @param {string} projectId - Project
 * @param {string} branch - Work branch
 * @returns {Promise<Row|undefined>} The latest job that changed it */
export const branchOwner = ({ store }, projectId, branch) =>
  store.get(
    "SELECT * FROM jobs WHERE project_id = ? AND branch = ? AND mode = 'rw' ORDER BY created_at DESC LIMIT 1",
    [projectId, branch]
  );

/**
 * Separates the branch being continued from the new job's output branch.
 * A blocker may name the review as its parent, or just name the work branch.
 *
 * @param {QueueDeps} deps - The store
 * @param {string} projectId - The resolved project
 * @param {z.output<typeof enqueueSchema>} data - Validated job options
 * @param {{ integration: boolean, rerunId?: string, defaultBranch?: string|null }} origin
 * - A merge queue job starts at the commit it names, never at the reviewed
 * head. A copy continues what its source did.
 * @returns {Promise<Job|null|undefined>} Source of the recorded commit
 */
const resolveWork = async (
  deps,
  projectId,
  data,
  { integration, rerunId, defaultBranch }
) => {
  let source = await parentWork(deps, projectId, data.parentId);
  if (data.kind === 'review') {
    const work = source && toJob(source);
    await recordReview(deps, data, work);
    return work;
  }
  if (data.mode === 'ro' || integration) {
    return;
  }
  const names = [data.branch];
  if (!rerunId && !namesTarget(data, defaultBranch)) {
    names.push(data.baseRef);
  }
  for (const requested of data.parentId ? [] : names) {
    if (!requested) {
      continue;
    }
    const owner = await branchOwner(deps, projectId, requested);
    if (owner) {
      source = owner;
      break;
    }
  }
  if (
    source?.mode !== 'rw' ||
    (!source.branch && !toJob(source).metadata.commit)
  ) {
    return;
  }

  const work = toJob(source);
  recordFix(data, work);
  return work;
};

// A JSON enqueue request cannot supply the source of a trusted rerun.
export const rerunSource = Symbol('rerunSource');

/** @param {Row} root - Review series root
 * @returns {boolean} Whether automatic review still reserves its branch */
export const fixReserved = root =>
  fromJson(root.review_data, {}).policy === 'converge' &&
  activeSeries.includes(root.review_status);

/** Serialize fixes with the controller before either caller can enqueue.
 * @param {QueueDeps} deps - Queue
 * @param {string} id - Continued work
 * @param {boolean} managed - Daemon dispatch */
async function assertFixSlot(deps, id, managed) {
  const parent = await deps.store.get(
    'SELECT review_root FROM jobs WHERE id=?',
    [id]
  );
  const root = await lockJob(deps, parent?.review_root ?? id);
  const data = fromJson(root.review_data, {});
  if (!fixReserved(root)) {
    return;
  }
  if (!managed || data.workId !== id) {
    throw conflict('Review autopilot already manages this work item');
  }
  const active = await deps.store.get(
    "SELECT id FROM jobs WHERE review_root=? AND mode='rw' AND state IN ('queued','leased','running','parked')",
    [root.id]
  );
  if (active) {
    throw conflict(`Fix ${active.id} is already active`);
  }
}

/** The review series a new job belongs to, from its parent or rerun source.
 * @param {QueueDeps} deps - Services
 * @param {string} projectId - Destination project
 * @param {z.output<typeof enqueueSchema>} data - Validated job
 * @param {string|undefined} rerunId - Verified rerun source
 * @returns {Promise<string|null>} The series' work root */
async function seriesOf(deps, projectId, data, rerunId) {
  const sourceId = rerunId ?? data.parentId;
  let source;
  if (sourceId) {
    source = await deps.store.get(
      'SELECT id, kind, created_by, parent_id, metadata FROM jobs WHERE id = ? AND project_id = ?',
      [sourceId, projectId]
    );
  }
  // Fresh copies keep the original prompt even after leaving the loop.
  // Carry its format only from the verified source, never from input metadata.
  delete data.metadata.automaticReviewFormat;
  if (
    rerunId &&
    data.kind === 'review' &&
    source?.kind === 'review' &&
    source.parent_id &&
    source.parent_id === data.parentId &&
    (source.created_by === 'review-autopilot' ||
      fromJson(source.metadata, {}).automaticReviewFormat === true)
  ) {
    data.metadata.automaticReviewFormat = true;
  }
  if (rerunId && !source) {
    throw invalid(`rerun source ${rerunId} not found in this project`);
  }
  if (!source) {
    return null;
  }
  return data.kind === 'review'
    ? lockActiveSeries(deps, source.id, data.parentId)
    : workRoot(deps, source.id);
}

/** @param {QueueDeps} deps - Store
 * @param {z.output<typeof enqueueSchema>} data - Continuation
 * @param {Job|null|undefined} work - Source
 * @returns {Promise<boolean>} Whether publication may release the pin
 */
async function keepLocal(deps, data, work) {
  if (!work?.leaseNode) {
    return false;
  }
  const local = await holdsOnlyCopy(deps, work);
  if (!local) {
    return false;
  }
  if (data.nodeAffinity && data.nodeAffinity !== work.leaseNode) {
    throw invalid(
      `The saved commit is only on node ${work.leaseNode}. Publish it before choosing another node.`
    );
  }
  const kept = !data.nodeAffinity;
  data.nodeAffinity = work.leaseNode;
  return kept;
}

/** A fix can name a review which resolves to a different parent.
 * @param {QueueDeps} deps - Services
 * @param {string} projectId - Destination project
 * @param {z.output<typeof enqueueSchema>} data - Validated job
 * @param {{managed:boolean, rerunId?:string, defaultBranch?:string|null, by?:string}} origin - Managed continuation, verified rerun source, the project's default branch and creator
 * @returns {Promise<{ kept:boolean, sources: Set<unknown>, reviewSeries: string | null, publicationSources: (string|undefined)[], loopRoot: string | null }>}
 * Jobs this one continues, its review series and, for a fix of a review loop,
 * the work whose loop it is.
 */
export const linkWork = async (
  deps,
  projectId,
  data,
  { managed, rerunId, defaultBranch, by }
) => {
  const requested = data.parentId;
  const integration = by === 'merge-queue' && Boolean(data.metadata.mergeHead);
  if (requested) {
    delete data.metadata.fixOf;
  }
  // Nodes and the merge queue take this from the daemon alone.
  delete data.metadata.reviewStandIn;
  const work = await resolveWork(deps, projectId, data, {
    integration,
    rerunId,
    defaultBranch,
  });
  const kept = await keepLocal(deps, data, work);
  if (data.mode === 'rw' && data.metadata.fixOf && data.parentId) {
    await assertFixSlot(deps, data.parentId, managed);
  }
  let loopRoot = null;
  if (managed && data.mode === 'rw' && data.parentId) {
    const parent = await lockJob(deps, data.parentId);
    if (
      !parent.branch ||
      parent.project_id !== projectId ||
      parent.branch !== data.metadata.fixBranch
    ) {
      throw invalid('Review continuation requires the original work branch');
    }
    const project = await deps.projects.get(projectId, { idOnly: true });
    const rules = await currentBranchRules(project, deps.settings);
    assertJobBranch(parent.branch, rules);
    data.branch = parent.branch;
    // A rerun or a follow-up starts a loop of its own in an older series.
    loopRoot = String(parent.review_root ?? parent.id);
  }
  const reviewSeries = await seriesOf(deps, projectId, data, rerunId);
  const sources = new Set([requested, data.parentId, data.metadata.rerunOf]);
  const publicationSources = [work?.id, rerunId];
  return { sources, reviewSeries, publicationSources, loopRoot, kept };
};

/** Preserve the restriction even if retention removes the parent first.
 * @param {ServiceDeps} deps - Services
 * @param {string} id - New job
 * @param {Set<unknown>} sources - Work used by the new job
 */
export const inheritContext = async ({ store, clock }, id, sources) => {
  for (const source of sources) {
    if (typeof source === 'string') {
      await store.run(
        `INSERT INTO job_personal_context SELECT ?,person_id,? FROM job_personal_context WHERE job_id=? ON CONFLICT DO NOTHING`,
        [id, clock.now(), source]
      );
    }
  }
};

/** Take locks in the same root, work, review order as the daemon.
 * @param {QueueDeps} deps - Queue services
 * @param {string} id - Job being retried or resumed
 * @returns {Promise<Row>} The locked job row. */
export async function lockForResume(deps, id) {
  const { store } = deps;
  const member = await store.get(
    'SELECT review_root,kind,project_id,parent_id FROM jobs WHERE id=?',
    [id]
  );
  let work;
  if (member?.kind === 'review' && member.parent_id) {
    work = await parentWork(deps, member.project_id, member.parent_id);
  }
  const rootId = member?.review_root ?? work?.review_root ?? work?.id;
  let root;
  if (rootId) {
    root = await store.get(`SELECT * FROM jobs WHERE id=?${forUpdate(store)}`, [
      rootId,
    ]);
  }
  if (work && member) {
    await lockJob(deps, work.id);
    if (work.id !== member.parent_id) {
      await store.run('UPDATE jobs SET parent_id=? WHERE id=?', [work.id, id]);
    }
  }
  const row = await lockJob(deps, id);
  assertRepeatable(toJob(row));
  assertRetryFix(root, row);
  if (row.kind === 'review') {
    const triage = row.created_by === 'review-triage';
    await startReview(deps, id, toJob(row), triage);
  }
  if (root) {
    await resumeSeries(deps, root, id);
  }
  return row;
}

/** Its copy would run as ordinary work.
 * @param {Job} job - Job to run again */
export function assertRepeatable(job) {
  if (isProofRun(job)) {
    throw conflict(
      'This job was to prove a check rule. Vespiary no longer does that, so it cannot run again'
    );
  }
}

/** @param {Row|null|undefined} root - Locked work item
 * @param {Row} row - Job being retried */
function assertRetryFix(root, row) {
  if (!root || row.mode !== 'rw') {
    return;
  }
  const data = fromJson(root.review_data, {});
  if (
    data.policy === 'converge' &&
    activeSeries.includes(root.review_status) &&
    data.workId !== row.id
  ) {
    throw conflict('A newer fix is active for this work item');
  }
}

/** @param {QueueDeps} deps - Queue services
 * @param {Row} root - Locked series
 * @param {string} id - Resuming child */
async function resumeSeries(deps, root, id) {
  const series = fromJson(root.review_data, {});
  const paused = root.review_status === 'paused';
  const status = paused ? series.pausedFrom : root.review_status;
  let next;
  if (
    ['fix failed', 'review cancelled'].includes(status) &&
    series.workId === id
  ) {
    next = 'fixing';
  } else if (
    series.reviewId === id &&
    ['review cancelled', 'review failed'].includes(status)
  ) {
    next = 'reviewing';
  }
  if (next) {
    if (paused) {
      series.pausedFrom = next;
    }
    await transition(deps, toJob(root), paused ? 'paused' : next, {
      data: series,
    });
  }
}
