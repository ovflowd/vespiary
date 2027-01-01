import { conflict, notFound } from '#core/errors.mjs';
import { toJson } from '#store/columns.mjs';
import { sqlList } from '#store/sql.mjs';

import { hasUnpushedCommit, toJob } from '../job-model.mjs';
import { schedulingMetadata } from './metadata.mjs';
import { possibleTarget, targetOn } from './node-target.mjs';
import { noteRetarget } from './review-retarget.mjs';
import { jobSubject, lockJob, reload } from './rows.mjs';

/** @import { Row } from '#store/types.d.ts' */
/** @import { Actor, Job, QueueDeps } from '../types.d.ts' */

/** The review loop's own jobs. Their node comes from the work they continue,
 * unless somebody chose one for the job itself. */
const LOOP = ['review-autopilot', 'review-triage'];

/**
 * The node somebody asked for. One that a job was only kept on, because it had
 * unfinished work there, is no wish.
 * @param {Job} root - First job of the work item
 * @param {Job} work - Its newest work
 * @returns {string|null} The node, if any
 */
const askedNode = (root, work) => {
  const { metadata, nodeAffinity } = LOOP.includes(work.createdBy)
    ? root
    : work;
  return metadata.keptOnNode === true || metadata.keptForCommit === true
    ? null
    : nodeAffinity;
};

/**
 * Tells whether someone asked for this node and the job may still leave it.
 *
 * @param {Record<string,unknown>} metadata - Of a job
 * @returns {boolean} Whether the pin still binds
 */
const isChosen = ({ nodeChosen, keptOnNode }) =>
  nodeChosen === true && keptOnNode !== true;

/**
 * Whether only the node of a finished job has its commit: the job made it and
 * has not pushed it, or added nothing to a commit that a job made there and has
 * not pushed. What a node reports can only keep work on that same node.
 * @param {Pick<QueueDeps,'store'>} deps - Store
 * @param {Pick<Job,'projectId'|'leaseNode'|'metadata'>} work - Finished job
 * @returns {Promise<boolean>} True while no other node can get the commit
 */
export const holdsOnlyCopy = async (
  { store },
  { projectId, leaseNode, metadata }
) => {
  if (hasUnpushedCommit(metadata)) {
    return true;
  }
  const { commit, commits, pushed } = metadata;
  const unchanged = hasUnpushedCommit({ commit, commits: 1, pushed });
  if (commits !== 0 || !unchanged || !leaseNode) {
    return false;
  }
  // The commit is hexadecimal, so it holds no wildcard.
  const rows = await store.all(
    'SELECT metadata FROM jobs WHERE project_id=? AND lease_node=? AND CAST(metadata AS TEXT) LIKE ?',
    [projectId, leaseNode, `%${commit}%`]
  );
  return rows.some(row => {
    const made = schedulingMetadata(row);
    return made.commit === commit && hasUnpushedCommit(made);
  });
};

/**
 * Where the next job of a work item can run: on the node with the only copy
 * of the commit until that is on the Git host, then wherever was asked for.
 * @param {Pick<QueueDeps,'store'>} deps - Store
 * @param {Job} root - First job of the work item
 * @param {Job} work - Its newest work
 * @returns {Promise<string|null>} The node, or null for any
 */
export const nextNode = async (deps, root, work) => {
  const local = await holdsOnlyCopy(deps, work);
  return local ? work.leaseNode : askedNode(root, work);
};

/**
 * @param {QueueDeps} deps - Store
 * @param {Row} row - Job of a work item
 * @returns {Promise<{root:Job,work:Job}|null>} What it continues
 */
const workOf = async ({ store }, row) => {
  if (!row.parent_id) {
    return null;
  }
  const work = await store.get('SELECT * FROM jobs WHERE id = ?', [
    row.parent_id,
  ]);
  if (!work) {
    return null;
  }
  const root = await store.get('SELECT * FROM jobs WHERE id = ?', [
    row.review_root ?? work.review_root ?? work.id,
  ]);
  return { root: toJob(root ?? work), work: toJob(work) };
};

/**
 * A base that moved leaves edits in the worktree that no commit has.
 * @param {Row} row - Queued job
 * @returns {boolean} Whether there are edits
 */
const hasEdits = row => Number(schedulingMetadata(row).baseRequeues) > 0;

/**
 * Say whether a job must stay on its node for the sake of its input.
 * @param {QueueDeps} deps - Store
 * @param {Row} row - Queued job
 * @returns {Promise<boolean>} True when another node lacks what it needs
 */
export const boundToNode = async (deps, row) => {
  if (hasEdits(row)) {
    return true;
  }
  const item = await workOf(deps, row);
  const { commit, commits, pushed } = item?.work.metadata ?? {};
  if (
    !item ||
    typeof commit !== 'string' ||
    pushed ||
    item.work.leaseNode !== row.node_affinity
  ) {
    return false;
  }
  if (commits !== 0) {
    return true;
  }
  const local = await holdsOnlyCopy(deps, item.work);
  return local;
};

/**
 * Builds the change notice for a job that moved.
 *
 * @param {Row} row - Job whose node changed
 * @returns {{ jobIds: string[], projectIds: string[], to: 'node' | string }}
 * The change notice
 */
const changed = row => ({
  jobIds: [row.id],
  projectIds: [row.project_id],
  to: 'node',
});

/**
 * Where a copy of a finished job can run.
 * @param {QueueDeps} deps - Store
 * @param {Row} row - Finished job
 * @returns {Promise<string|null>} The node, or null for any
 */
export const rerunNode = async (deps, row) => {
  const job = toJob(row);
  if (!LOOP.includes(job.createdBy) || isChosen(job.metadata)) {
    return askedNode(job, job);
  }
  const item = await workOf(deps, row);
  if (!item) {
    return job.nodeAffinity;
  }
  const node = await nextNode(deps, item.root, item.work);
  return node;
};

/**
 * A job that changed nothing is never pushed itself, so its commit counts.
 * @param {QueueDeps} deps - Store
 * @param {Job} work - Finished job
 * @returns {Promise<boolean>} Whether what continues it can leave its node
 */
const isOnHost = async (deps, work) => {
  const { pushed, commits } = work.metadata;
  if (!pushed && commits !== 0) {
    return false;
  }
  const local = await holdsOnlyCopy(deps, work);
  return !local;
};

/**
 * Let go of jobs that waited for a commit which is on the
 * Git host by now, or whose node nobody asked for. One that cannot run
 * elsewhere stays, and moving it by hand says why.
 * @param {QueueDeps} deps - Lease transaction
 */
export const freeNodes = async deps => {
  const { store, tx, clock } = deps;
  const rows = await store.all(
    `SELECT * FROM jobs WHERE state = 'queued' AND node_affinity IS NOT NULL AND (created_by IN ${sqlList(LOOP)} OR parent_id IS NOT NULL)`,
    LOOP
  );
  for (const row of rows) {
    const metadata = schedulingMetadata(row);
    const managed = LOOP.includes(row.created_by);
    if (
      (!managed && metadata.keptForCommit !== true) ||
      hasEdits(row) ||
      isChosen(metadata)
    ) {
      continue;
    }
    const item = await workOf(deps, row);
    if (!item) {
      continue;
    }
    const released = await isOnHost(deps, item.work);
    if (!released) {
      continue;
    }
    const node = managed ? askedNode(item.root, item.work) : null;
    if (node === row.node_affinity) {
      continue;
    }
    const target = await possibleTarget(deps, row, node);
    if (!target) {
      continue;
    }
    const { model, effort, node_targets: targets } = target;
    const freed = await store.run(
      "UPDATE jobs SET node_affinity = ?, model = ?, effort = ?, node_targets = ?, updated_at = ? WHERE id = ? AND state = 'queued' AND updated_at = ?",
      [node, model, effort, targets, clock.now(), row.id, row.updated_at]
    );
    if (freed.changes) {
      await tx.append('job.updated', jobSubject(row), changed(row));
    }
  }
};

/**
 * Move a waiting job to another node, or let any node take it.
 * @param {QueueDeps} deps - Queue services
 * @param {string} id - Job
 * @param {string|null} nodeId - Node, or null for any
 * @param {Actor} actor - Who asked for it
 * @returns {Promise<Job>} The job
 */
export const setNode = async (deps, id, nodeId, { by }) => {
  const { store, tx, clock } = deps;
  return tx.run(async () => {
    const row = await lockJob(deps, id);
    if (row.state !== 'queued' && row.state !== 'parked') {
      throw conflict(
        `the node can only change while queued or parked (job ${id} is ${row.state})`
      );
    }
    const metadata = schedulingMetadata(row);
    const leaves = row.node_affinity !== nodeId;
    if (!leaves && isChosen(metadata)) {
      return reload(deps, id);
    }
    const names = await nodeNames(deps, [row.node_affinity, nodeId]);
    const bound = await boundToNode(deps, row);
    if (leaves && bound && row.node_affinity) {
      throw conflict(
        `Its work is saved only on ${names.get(row.node_affinity) ?? row.node_affinity}, so no other node can run it`
      );
    }
    if (nodeId !== null && !names.has(nodeId)) {
      throw notFound(`node ${nodeId} not found`);
    }
    const target = await targetOn(deps, row, nodeId);
    const { model, effort, node_targets: targets } = target;
    delete metadata.keptOnNode;
    delete metadata.keptForCommit;
    metadata.nodeChosen = true;
    noteRetarget(row, metadata, { ...target, node_affinity: nodeId });
    await store.run(
      'UPDATE jobs SET node_affinity = ?, model = ?, effort = ?, node_targets = ?, metadata = ?, updated_at = ? WHERE id = ?',
      [nodeId, model, effort, targets, toJson(metadata), clock.now(), id]
    );
    await tx.append('job.updated', jobSubject(row), { ...changed(row), by });

    return reload(deps, id);
  });
};

/**
 * @param {QueueDeps} deps - Store
 * @param {(string|null)[]} ids - Nodes
 * @returns {Promise<Map<string,string>>} Names of the known ones
 */
export const nodeNames = async ({ store }, ids) => {
  const known = ids.filter(id => id !== null);
  if (!known.length) {
    return new Map();
  }
  const rows = await store.all(
    `SELECT id, name FROM nodes WHERE id IN ${sqlList(known)}`,
    known
  );
  return new Map(rows.map(row => [String(row.id), String(row.name)]));
};

/** Older queues recorded the input without pinning its node. Check again
 * before routing, including on retries and during rolling upgrades.
 * @param {QueueDeps} deps - Queue
 * @param {Row} row - Candidate
 * @param {string} node - Node asking for work
 * @returns {Promise<boolean>} Whether this node can get the saved commit
 */
export async function hasSource(deps, row, node) {
  if (!row.parent_id) {
    return true;
  }
  const metadata = schedulingMetadata(row);
  const commit =
    row.kind === 'review' ? metadata.reviewCommit : metadata.fixCommit;
  if (typeof commit !== 'string') {
    return true;
  }
  const parent = await deps.store.get(
    'SELECT lease_node,metadata FROM jobs WHERE id=? AND project_id=?',
    [row.parent_id, row.project_id]
  );
  if (!parent?.lease_node || parent.lease_node === node) {
    return true;
  }
  const saved = schedulingMetadata(parent);
  if (saved.commit !== commit) {
    return true;
  }
  const local = await holdsOnlyCopy(deps, {
    projectId: String(row.project_id),
    leaseNode: String(parent.lease_node),
    metadata: saved,
  });
  return !local;
}
