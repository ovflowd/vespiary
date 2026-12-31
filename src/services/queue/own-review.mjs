/**
 * Who may review what: no satellite reviews its own work while another node can,
 * and only an independent approval vouches for a commit.
 */
import { branchJob, branchName } from '#git/branches/work-target.mjs';
import { fromJson, toJson } from '#store/columns.mjs';

import { OTHER_NODE_WAIT_MS } from '../constants.mjs';
import { list as listNodes } from '../nodes.mjs';
import { revision } from '../work-base.mjs';
import { hasOtherNode } from './holds.mjs';
import { offerReader } from './node-holds.mjs';
import { lockJob } from './rows.mjs';

/** @import { Row } from '#store/types.d.ts' */
/** @import { LeaseRequest, NodeInfo, QueueDeps } from '../types.d.ts' */

/** @param {Record<string,any>} metadata - Job metadata
 * @returns {string[]} The satellites that held the job */
const ranOn = ({ ranOn: nodes }) => (Array.isArray(nodes) ? nodes : []);

const spawned = /^job:(.+)$/;

/** Writing jobs that made a commit a job starts from. Landed work is reviewed,
 * so a start there takes over no author.
 * @param {QueueDeps['store']} store - Job history
 * @param {string} project - Repository id
 * @param {string} base - What a job starts from
 * @returns {Promise<unknown[]>} Their ids, where it is a commit */
const madeBy = async (store, project, base) => {
  if (!revision.test(base)) {
    return [];
  }
  const rows = await store.all(
    `SELECT id FROM jobs WHERE project_id = ? AND mode = 'rw' AND metadata ->> 'commit' = ?
       AND NOT EXISTS (SELECT 1 FROM audit WHERE action = 'merge.landed' AND target = jobs.id)`,
    [project, base]
  );
  return rows.map(row => row.id);
};

/**
 * The jobs whose changes a job may hold: what it continues, repeats or was
 * asked for by, and the work its base names.
 *
 * @param {Row} work - Job
 * @param {(base:string)=>Promise<unknown[]>} madeAt - Jobs that made a commit
 * @returns {Promise<unknown[]>} Job ids
 */
const sources = async (work, madeAt) => {
  const { fixOf, rerunOf, retryOf } = fromJson(work.metadata, {});
  const base = work.base_ref ?? '';
  const made = await madeAt(base);
  return [
    work.parent_id,
    fixOf,
    rerunOf,
    retryOf,
    spawned.exec(work.created_by ?? '')?.[1],
    branchJob(branchName(base)),
    ...made,
  ];
};

/**
 * The nodes that ran the work a review is about, or work it continues. Holding
 * a job once counts: the node could push to its branch.
 *
 * @param {QueueDeps} deps - Store
 * @param {Row} review - Review job
 * @param {ReturnType<typeof commitReader>} [madeAt] - Lookups already made
 * @returns {Promise<Set<string>>} Node ids
 */
const authorsOf = async ({ store }, review, madeAt = commitReader(store)) => {
  const project = String(review.project_id);
  const authors = new Set();
  const ids = new Set([review.parent_id]);
  // A set also visits what is added while going through it.
  for (const id of ids) {
    if (typeof id !== 'string') {
      continue;
    }
    const work = await store.get(
      'SELECT mode, lease_node, parent_id, created_by, base_ref, metadata FROM jobs WHERE id = ? AND project_id = ?',
      [id, review.project_id]
    );
    if (!work) {
      continue;
    }
    if (work.mode === 'rw' && work.lease_node) {
      authors.add(work.lease_node);
    }
    for (const node of ranOn(fromJson(work.metadata, {}))) {
      authors.add(node);
    }
    const before = await sources(work, base => madeAt(project, base));
    for (const source of before) {
      ids.add(source);
    }
  }
  return authors;
};

/** @param {QueueDeps['store']} store - Job history
 * @returns {(project:string,base:string)=>Promise<unknown[]>} `madeBy`, asked
 * once for each start */
const commitReader = store => {
  /** @type {Map<string,Promise<unknown[]>>} */
  const known = new Map();
  return (project, base) => {
    const key = `${project} ${base}`;
    const made = known.get(key) ?? madeBy(store, project, base);
    known.set(key, made);
    return made;
  };
};

/**
 * What one lease request reads once for all the reviews of the node's own work.
 *
 * @param {QueueDeps} deps - Store
 * @returns {{nodes:()=>Promise<NodeInfo[]>,offerOf:ReturnType<typeof offerReader>,madeAt:ReturnType<typeof commitReader>}}
 * Heartbeats, offers and who made a commit
 */
export const fleetReader = deps => {
  /** @type {Promise<NodeInfo[]>|undefined} */
  let nodes;
  return {
    /** @returns {Promise<NodeInfo[]>} Heartbeats, read at the first call */
    nodes: () => (nodes ??= listNodes(deps)),
    offerOf: offerReader(deps),
    madeAt: commitReader(deps.store),
  };
};

/**
 * A satellite leaves a review of its own work to another node for a while.
 * After that it takes it, as waiting longer could strand the work.
 *
 * @param {QueueDeps} deps - Store and time
 * @param {Row} candidate - Queued job
 * @param {{request:LeaseRequest,fleet:ReturnType<typeof fleetReader>}} scheduling
 * Node that asks, and the other nodes
 * @returns {Promise<boolean>} Whether the node must not take it now
 */
export const leftToOthers = async (deps, candidate, { request, fleet }) => {
  const { nodeId, noFileProjects } = request;
  if (!noFileProjects || candidate.kind !== 'review') {
    return false;
  }
  const authors = await authorsOf(deps, candidate, fleet.madeAt);
  if (!authors.has(nodeId)) {
    return false;
  }
  const now = deps.clock.now();
  const since = Number(candidate.available_at ?? candidate.created_at);
  if (now - since >= OTHER_NODE_WAIT_MS) {
    return false;
  }
  const nodes = await fleet.nodes();
  const { offerOf } = fleet;
  const asked = { nodes, offerOf, nodeId, now, authors };
  return hasOtherNode(deps, candidate, asked);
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
      const authors = await authorsOf(deps, row);
      own = authors.has(nodeId);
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
       AND metadata ->> 'ownWork' IS NULL AND metadata ->> 'retargeted' IS NULL LIMIT 1`,
    [work.projectId, commit]
  );
  return Boolean(row);
};
