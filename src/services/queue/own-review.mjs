/**
 * Who may review what: no satellite reviews its own work while another node can,
 * and only an independent approval vouches for a commit.
 */
import { fromJson, toJson } from '#store/columns.mjs';

import { OTHER_NODE_WAIT_MS } from '../constants.mjs';
import { list as listNodes } from '../nodes.mjs';
import { hasOtherNode } from './holds.mjs';
import { lockJob } from './rows.mjs';

/** @import { Row } from '#store/types.d.ts' */
/** @import { LeaseRequest, QueueDeps } from '../types.d.ts' */

/** @param {Record<string,any>} metadata - Job metadata
 * @returns {string[]} The satellites that held the job */
const ranOn = ({ ranOn: nodes }) => (Array.isArray(nodes) ? nodes : []);

/**
 * Whether a node ran the work a review is about, or the work that one
 * continues. Holding it once counts: the node could push to its branch.
 *
 * @param {QueueDeps} deps - Store
 * @param {Row} review - Review job
 * @param {string} nodeId - Node
 * @returns {Promise<boolean>} True for the node's own work
 */
const wrote = async ({ store }, review, nodeId) => {
  let id = review.parent_id;
  const seen = new Set();
  while (id && !seen.has(id)) {
    seen.add(id);
    const work = await store.get(
      'SELECT mode, lease_node, metadata FROM jobs WHERE id = ? AND project_id = ?',
      [id, review.project_id]
    );
    if (!work) {
      return false;
    }
    const metadata = fromJson(work.metadata, {});
    const last = work.mode === 'rw' && work.lease_node === nodeId;
    if (last || ranOn(metadata).includes(nodeId)) {
      return true;
    }
    id = metadata.fixOf;
  }
  return false;
};

/**
 * A satellite leaves a review of its own work to another node for a while.
 * After that it takes it, as waiting longer could strand the work.
 *
 * @param {QueueDeps} deps - Store and time
 * @param {Row} candidate - Queued job
 * @param {LeaseRequest} request - Node that asks
 * @returns {Promise<boolean>} Whether the node must not take it now
 */
export const leftToOthers = async (deps, candidate, request) => {
  const { nodeId, noFileProjects } = request;
  if (!noFileProjects || candidate.kind !== 'review') {
    return false;
  }
  const own = await wrote(deps, candidate, nodeId);
  if (!own) {
    return false;
  }
  const now = deps.clock.now();
  const since = Number(candidate.available_at ?? candidate.created_at);
  if (now - since >= OTHER_NODE_WAIT_MS) {
    return false;
  }
  const nodes = await listNodes(deps);
  return hasOtherNode(nodes, candidate, { nodeId, now });
};

/**
 * Notes who wrote and who reviews, which only the lease knows. A review by the
 * node that wrote the work counts for no standing approval.
 *
 * @param {QueueDeps} deps - Store
 * @param {LeaseRequest} request - Node that took the job
 * @param {string} id - Job id
 * @returns {Promise<void>}
 */
export const noteRun = async (deps, request, id) => {
  const { nodeId, noFileProjects } = request;
  const row = await lockJob(deps, id);
  const metadata = fromJson(row.metadata, {});
  if (row.kind === 'review') {
    // Whoever takes it writes the report, so an earlier holder leaves no mark.
    let own = false;
    if (noFileProjects) {
      own = await wrote(deps, row, nodeId);
    }
    if (Boolean(metadata.ownWork) === own) {
      return;
    }
    metadata.ownWork = own || undefined;
  } else if (noFileProjects && (row.mode === 'rw' || metadata.hunkOnly)) {
    metadata.ranOn = [...new Set([...ranOn(metadata), nodeId])];
  } else {
    return;
  }
  await deps.store.run('UPDATE jobs SET metadata = ? WHERE id = ?', [
    toJson(metadata),
    id,
  ]);
};

/** @param {QueueDeps} deps - Store
 * @param {{projectId:string}|null|undefined} work - Reviewed work
 * @param {string|null|undefined} commit - Start of the reviewed range
 * @returns {Promise<boolean>} Whether an independent review approved it */
export const wasApproved = async ({ store }, work, commit) => {
  if (!work || !commit) {
    return false;
  }
  const row = await store.get(
    `SELECT id FROM jobs WHERE project_id=? AND kind='review' AND state='succeeded'
       AND metadata ->> 'reviewCommit'=? AND metadata ->> 'verdict'='APPROVED'
       AND metadata ->> 'ownWork' IS NULL LIMIT 1`,
    [work.projectId, commit]
  );
  return Boolean(row);
};
