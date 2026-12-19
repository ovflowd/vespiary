import { invalid } from '#core/errors.mjs';

import { toJob } from '../job-model.mjs';

/** @import { z } from 'zod' */
/** @import { Row } from '#store/types.d.ts' */
/** @import { Job, QueueDeps } from '../types.d.ts' */
/** @import { enqueueSchema } from './manage.mjs' */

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
  const parent = await store.get('SELECT * FROM jobs WHERE id = ?', [parentId]);
  if (!parent) {
    throw invalid(`parent job ${parentId} not found`);
  }
  if (parent.project_id !== projectId) {
    return null;
  }
  if (parent.kind === 'review' && parent.parent_id) {
    return store.get('SELECT * FROM jobs WHERE id = ? AND project_id = ?', [
      parent.parent_id,
      projectId,
    ]);
  }

  return parent;
};

/**
 * Keeps the target base for the ancestry check at execution time.
 *
 * @param {z.output<typeof enqueueSchema>} data - Validated job options
 * @param {Job} original - The job whose work continues
 */
const recordFix = (data, original) => {
  data.parentId = original.id;
  data.metadata.fixOf = original.id;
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
    data.baseRef = original.baseRef;
  }
};

/**
 * @param {z.output<typeof enqueueSchema>} data - Review options
 * @param {Row | null | undefined} source - Parent work
 */
const recordReview = (data, source) => {
  if (data.parentId) {
    if (data.mode === 'rw' || data.branch) {
      throw invalid(
        'Reviews with a parent are read-only (mode ro) and cannot specify an output branch'
      );
    }
    const commit = source && toJob(source).metadata.commit;
    data.metadata.reviewCommit = typeof commit === 'string' ? commit : null;
    data.baseRef = typeof commit === 'string' ? commit : null;
  } else {
    data.baseRef ??= data.branch;
  }
};

/**
 * Separates the branch being continued from the new job's output branch.
 * A blocker may name the review as its parent, or just name the work branch.
 *
 * @param {QueueDeps} deps - The store
 * @param {string} projectId - The resolved project
 * @param {z.output<typeof enqueueSchema>} data - Validated job options
 */
const resolveWork = async (deps, projectId, data) => {
  const { store } = deps;
  let source = await parentWork(deps, projectId, data.parentId);
  if (data.kind === 'review') {
    recordReview(data, source);
    return;
  }
  if (data.mode === 'ro') {
    return;
  }
  for (const requested of data.parentId ? [] : [data.branch, data.baseRef]) {
    if (!requested) {
      continue;
    }
    const owner = await store.get(
      "SELECT * FROM jobs WHERE project_id = ? AND branch = ? AND mode = 'rw' ORDER BY created_at DESC LIMIT 1",
      [projectId, requested]
    );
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

  recordFix(data, toJob(source));
};

/** A fix can name a review which resolves to a different parent.
 * @param {QueueDeps} deps - Services
 * @param {string} projectId - Destination project
 * @param {z.output<typeof enqueueSchema>} data - Validated job
 */
export const linkWork = async (deps, projectId, data) => {
  const requested = data.parentId;
  await resolveWork(deps, projectId, data);
  return new Set([requested, data.parentId, data.metadata.rerunOf]);
};

/** Preserve the restriction even if retention removes the parent first.
 * @param {QueueDeps} deps - Services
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
