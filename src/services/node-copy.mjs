import {
  COPY_BYTES,
  COPY_FINISHED_JOBS,
  COPY_OPEN_JOBS,
  COPY_PROJECTS,
  COPY_RECENT_MS,
  COPY_TITLE_CHARS,
} from '#cluster/constants.mjs';
import { PROVIDER_IDS } from '#config/constants.mjs';
import { bindOperations } from '#core/operations.mjs';
import { scrubText } from '#core/scrub.mjs';
import { truncate } from '#core/text.mjs';
import { FILE_REMOTE_KINDS } from '#sources/constants.mjs';
import { toJson } from '#store/columns.mjs';
import { sqlList } from '#store/sql.mjs';

import {
  ACTIVE_STATES_SQL,
  FINISHED_STATES,
  NODE_JOINED,
} from './constants.mjs';
import { getValue } from './kv.mjs';
import { runsProviderJobs } from './nodes.mjs';
import { LABELS_FIT } from './queue/lease/candidates.mjs';

/** @import { Row } from '#store/types.d.ts' */
/**
 * @import {
 *   CopiedJob,
 *   CopiedProject,
 *   NodeCopiesService,
 *   NodeCopy,
 *   NodeInfo,
 *   ServiceDeps,
 * } from './types.d.ts'
 */

// A list of what may leave, never `*`: a column added later stays here.
const OWN_COLUMNS =
  'id, project_id, title, kind, state, priority, created_at, started_at, finished_at';
const FINISHED_SQL = sqlList(FINISHED_STATES);
// `|| ''` keeps the node's index out: through it SQLite reads every job the
// node ever ran, and by finish time only those of the last week.
const RAN_SINCE = `lease_node || '' = ? AND state IN ${FINISHED_SQL} AND finished_at >= ?`;

/**
 * @param {unknown} value - A nullable time column
 * @returns {number | null} The time
 */
const time = value => (value === null ? null : Number(value));

/**
 * @param {Row} row - A job the node holds or ran
 * @returns {CopiedJob} What the node gets of it
 */
const ownJob = row => ({
  id: String(row.id),
  projectId: String(row.project_id),
  // Masked whole and cut afterwards: a cut can remove what marks a secret.
  title: truncate(scrubText(String(row.title), Infinity), COPY_TITLE_CHARS),
  kind: String(row.kind),
  state: String(row.state),
  priority: Number(row.priority),
  createdAt: Number(row.created_at),
  startedAt: time(row.started_at),
  finishedAt: time(row.finished_at),
  here: true,
});

/**
 * No title: the node neither holds nor ran this job, and its owner has no
 * rights here. A job from a private chat may name what it was about.
 *
 * @param {Row} row - A queued job the node could take
 * @returns {CopiedJob} What the node gets of it
 */
const waitingJob = row => ({
  id: String(row.id),
  projectId: String(row.project_id),
  kind: String(row.kind),
  state: String(row.state),
  priority: Number(row.priority),
});

/**
 * The projects of the jobs a node holds, then of those it ran lately, newest
 * first. A node leases from any project, so only what it runs says which are
 * its business. File projects never go to another node.
 *
 * @param {ServiceDeps} deps - The store
 * @param {Row[]} held - The jobs it holds
 * @param {Row[]} ran - The projects of its finished ones, newest first
 * @returns {Promise<CopiedProject[]>} All of them, more than a copy may hold
 */
const projectsOf = async ({ store }, held, ran) => {
  const ids = [
    ...new Set([...held, ...ran].map(row => String(row.project_id))),
  ];

  if (!ids.length) {
    return [];
  }

  const rows = await store.all(
    `SELECT id, name FROM projects WHERE id IN ${sqlList(ids)} AND source_kind NOT IN ${sqlList(FILE_REMOTE_KINDS)}`,
    [...ids, ...FILE_REMOTE_KINDS]
  );
  const names = new Map(rows.map(row => [String(row.id), String(row.name)]));

  return ids.flatMap(id => {
    const name = names.get(id);

    return name === undefined ? [] : [{ id, name }];
  });
};

/**
 * The queued jobs of those projects that the node could take, in queue order:
 * its labels, its pin and the providers its platform runs. Without an agent user every job on the node can read its database, so such a
 * node gets none. That is the node's own word.
 *
 * @param {ServiceDeps} deps - The store
 * @param {NodeInfo} node - The node
 * @param {{ ids: string[], limit: number }} of - The projects and the most rows
 * @returns {Promise<Row[]>} The jobs
 */
const waitingFor = async ({ store }, node, { ids, limit }) => {
  const providers = PROVIDER_IDS.filter(provider =>
    runsProviderJobs(node.platform, provider)
  );

  if (node.stats.agentUser !== true || !ids.length || !providers.length) {
    return [];
  }

  return store.all(
    `SELECT id, project_id, kind, state, priority FROM jobs
     WHERE state = 'queued' AND project_id IN ${sqlList(ids)}
       AND provider IN ${sqlList(providers)}
       AND (node_affinity IS NULL OR node_affinity = ?)
       AND ${LABELS_FIT[store.driver]}
     ORDER BY priority DESC, rank, created_at, id LIMIT ${limit}`,
    [...ids, ...providers, node.id, toJson(node.labels)]
  );
};

/**
 * The newest finished jobs a node ran in those projects.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string} nodeId - The node
 * @param {{ ids: string[], since: number }} of - The projects and how far back
 * @returns {Promise<Row[]>} The jobs
 */
const finishedBy = async ({ store }, nodeId, { ids, since }) => {
  if (!ids.length) {
    return [];
  }

  // `|| ''` keeps the project index out: it would read every job those
  // projects ever had.
  return store.all(
    `SELECT ${OWN_COLUMNS} FROM jobs
     WHERE ${RAN_SINCE} AND project_id || '' IN ${sqlList(ids)}
     ORDER BY finished_at DESC, id LIMIT ${COPY_FINISHED_JOBS}`,
    [nodeId, ...FINISHED_STATES, since, ...ids]
  );
};

/**
 * Drops jobs from the end, finished ones first, until the copy is small enough.
 *
 * @param {NodeCopy} copy - The whole of it
 * @returns {NodeCopy} What fits
 */
export const fitCopy = copy => {
  let bytes = Buffer.byteLength(
    JSON.stringify({ projects: copy.projects, jobs: [], cut: false })
  );
  let fits = 0;

  for (const job of copy.jobs) {
    // And the comma before it.
    bytes += Buffer.byteLength(JSON.stringify(job)) + 1;

    if (bytes > COPY_BYTES) {
      break;
    }

    fits += 1;
  }

  return fits === copy.jobs.length
    ? copy
    : { ...copy, jobs: copy.jobs.slice(0, fits), cut: true };
};

/**
 * What a node may keep of this primary's projects and jobs: built field by
 * field, so nothing else of a row can follow.
 *
 * @param {ServiceDeps} deps - The store and the clock
 * @param {NodeInfo} node - The node
 * @returns {Promise<NodeCopy>} The held jobs, then the waiting ones, then the
 * newest finished ones
 */
const copyFor = async (deps, node) => {
  const { store, clock } = deps;

  if (!node.capabilities.includes('agents')) {
    return { projects: [], jobs: [], cut: false };
  }

  // Nodes added before this was recorded have the week alone.
  const joined = await getValue(deps, NODE_JOINED, node.id);
  const since = Math.max(clock.now() - COPY_RECENT_MS, Number(joined) || 0);
  const held = await store.all(
    `SELECT ${OWN_COLUMNS} FROM jobs WHERE lease_node = ? AND state IN ${ACTIVE_STATES_SQL}
     ORDER BY priority DESC, rank, created_at, id LIMIT ${COPY_OPEN_JOBS + 1}`,
    [node.id]
  );
  const ran = await store.all(
    `SELECT project_id FROM jobs WHERE ${RAN_SINCE}
     GROUP BY project_id ORDER BY MAX(finished_at) DESC, project_id`,
    [node.id, ...FINISHED_STATES, since]
  );
  const known = await projectsOf(deps, held, ran);
  const projects = known.slice(0, COPY_PROJECTS);
  const ids = projects.map(project => project.id);
  const kept = new Set(ids);
  const mine = held.filter(row => kept.has(String(row.project_id)));
  const open = mine.slice(0, COPY_OPEN_JOBS);
  const room = COPY_OPEN_JOBS - open.length;
  // One more than fits tells that some were left out.
  const waiting = await waitingFor(deps, node, { ids, limit: room + 1 });
  const finished = await finishedBy(deps, node.id, { ids, since });

  return fitCopy({
    projects,
    jobs: [
      ...open.map(ownJob),
      ...waiting.slice(0, room).map(waitingJob),
      ...finished.map(ownJob),
    ],
    cut:
      known.length > projects.length ||
      mine.length > open.length ||
      waiting.length > room,
  });
};

/**
 * @param {ServiceDeps} deps - The store and the clock
 * @returns {NodeCopiesService} The service
 */
export const createNodeCopiesService = deps =>
  bindOperations(deps, { for: copyFor });
