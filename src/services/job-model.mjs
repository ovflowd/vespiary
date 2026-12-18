import { scrubText } from '#services/logs.mjs';

import { fromJson, num } from './utils.mjs';

/** @import { Row } from '#store/types.d.ts' */
/** @import { Job, JobState, LeasedJob } from './types.d.ts' */

/**
 * Why a finished job's branch was not saved or pushed, from the `gitError` its
 * executor recorded. A satellite reports its metadata unchecked, so anything
 * but a non-empty string counts as no error.
 *
 * @param {Record<string, unknown>} metadata - The job's result metadata
 * @returns {string | null} The reason, or null when the branch is fine
 */
export const pushErrorOf = metadata => {
  const error = metadata.gitError;

  return typeof error === 'string' && error.trim()
    ? scrubText(error.trim(), Infinity)
    : null;
};

/**
 * Removes credentials from failures reported in satellite metadata.
 *
 * @param {Record<string,unknown>} metadata - Job metadata
 * @returns {Record<string,unknown>} Metadata for storage or delivery
 */
export const cleanJobMetadata = metadata => {
  const error = metadata.gitError;
  return typeof error === 'string'
    ? { ...metadata, gitError: scrubText(error, Infinity) }
    : metadata;
};

/**
 * Maps a `jobs` row. The lease token is a fencing capability: it is left out
 * here and only handed to the leasing node.
 *
 * @param {Row} row - The row
 * @returns {Job} The job
 */
export const toJob = row => ({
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
  error: row.error ? scrubText(row.error, Infinity) : (row.error ?? null),
  resultSummary: row.result_summary ?? null,
  pid: num(row.pid),
  metadata: cleanJobMetadata(fromJson(row.metadata, {})),
  pushError: pushErrorOf(fromJson(row.metadata, {})),
});

/**
 * Maps a `jobs` row for the node that leased it, with its lease token.
 *
 * @param {Row} row - The row
 * @returns {LeasedJob} The job and its lease token
 */
export const toLeasedJob = row => ({
  ...toJob(row),
  leaseToken: row.lease_token,
});
