import { fromJson, num } from "./shared.js";

export const JOB_STATES = /** @type {const} */ ([
  "queued",
  "leased",
  "running",
  "succeeded",
  "failed",
  "cancelled",
  "parked",
]);
export const ACTIVE_STATES = /** @type {const} */ (["leased", "running"]);
/** ACTIVE_STATES as an SQL list, for `state IN ${ACTIVE_STATES_SQL}`. */
export const ACTIVE_STATES_SQL = `(${ACTIVE_STATES.map((state) => `'${state}'`).join(", ")})`;
export const FINISHED_STATES = /** @type {const} */ (["succeeded", "failed", "cancelled", "parked"]);

/** @typedef {typeof JOB_STATES[number]} JobState */

/**
 * @typedef {object} Job
 * @property {string} id
 * @property {string} projectId
 * @property {string} title
 * @property {string} prompt
 * @property {'agent' | 'review'} kind
 * @property {string | null} parentId
 * @property {string} provider
 * @property {string | null} model
 * @property {string | null} accountId
 * @property {'rw' | 'ro'} mode
 * @property {string | null} baseRef
 * @property {string | null} branch
 * @property {string[]} labels
 * @property {string | null} nodeAffinity
 * @property {number} priority
 * @property {number} rank
 * @property {JobState} state
 * @property {number} attempts
 * @property {number} maxAttempts
 * @property {string} createdBy
 * @property {number} createdAt
 * @property {number} updatedAt
 * @property {number | null} startedAt
 * @property {number | null} finishedAt
 * @property {number | null} availableAt
 * @property {string | null} leaseNode
 * @property {number | null} leaseExpiresAt
 * @property {number | null} exitCode
 * @property {string | null} error
 * @property {string | null} resultSummary
 * @property {number | null} pid
 * @property {Record<string, any>} metadata
 * @property {number} [position]   1-based place among queued jobs (queue listings only)
 */

/** @typedef {Job & { leaseToken: string }} LeasedJob */

/**
 * The lease token is a fencing capability; it is deliberately left out and only handed to the leasing node.
 * @param {any} row
 * @returns {Job}
 */
export function toJob(row) {
  return {
    id: row.id,
    projectId: row.project_id,
    title: row.title,
    prompt: row.prompt,
    kind: row.kind,
    parentId: row.parent_id ?? null,
    provider: row.provider,
    model: row.model ?? null,
    accountId: row.account_id ?? null,
    mode: row.mode,
    baseRef: row.base_ref ?? null,
    branch: row.branch ?? null,
    labels: fromJson(row.labels, []),
    nodeAffinity: row.node_affinity ?? null,
    priority: Number(row.priority),
    rank: Number(row.rank),
    state: row.state,
    attempts: Number(row.attempts),
    maxAttempts: Number(row.max_attempts),
    createdBy: row.created_by,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    startedAt: num(row.started_at),
    finishedAt: num(row.finished_at),
    availableAt: num(row.available_at),
    leaseNode: row.lease_node ?? null,
    leaseExpiresAt: num(row.lease_expires_at),
    exitCode: num(row.exit_code),
    error: row.error ?? null,
    resultSummary: row.result_summary ?? null,
    pid: num(row.pid),
    metadata: fromJson(row.metadata, {}),
  };
}

/**
 * @param {any} row
 * @returns {LeasedJob}
 */
export function toLeasedJob(row) {
  return { ...toJob(row), leaseToken: row.lease_token };
}
