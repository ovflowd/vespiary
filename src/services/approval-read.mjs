import { OAUTH_SCOPE_PREFIX } from '#api/auth/oauth/constants.mjs';
import { actorName, nameMasked } from '#core/actors.mjs';
import { notFound } from '#core/errors.mjs';
import { normalizeApprovalRef } from '#core/ids.mjs';
import { fromJson, num } from '#store/columns.mjs';
import { sqlList, whereClause } from '#store/sql.mjs';

import {
  approvalConditions,
  approvalInProjects,
  personId,
} from './approval-query.mjs';
import { CHECKS_KEY, DECISION_KIND, RUNNER_JOB_KIND } from './constants.mjs';
import { STALE_DECISION_MS } from './decision-input.mjs';
import { clampLimit } from './pagination.mjs';

/** @import { Row } from '#store/types.d.ts' */
/** @import { ApprovalQuery } from './approval-query.mjs' */
/** @import { Approval, ServiceDeps } from './types.d.ts' */

/**
 * Names the actor in a summary stored with `token:<label>` in it, or with what
 * masking left of that. A held job's kept the label.
 *
 * @param {Row} row - The row
 * @returns {string} The summary
 */
const summaryOf = ({ kind, summary }) =>
  nameMasked(
    kind === RUNNER_JOB_KIND
      ? summary.replace(
          /(?<=\. Queued by )token:\S.*?(?= while a remote runner session )/s,
          actorName
        )
      : summary
  );

/**
 * How an answer was given. The token it used stays in the column, so that what
 * readers see names nothing but people.
 *
 * @param {unknown} stored - The column
 * @returns {NonNullable<Approval['answered']>} The record
 */
const answeredOf = stored => {
  const { how, person } = fromJson(stored, {});

  return { how, ...(person && { person }) };
};

/**
 * Maps an `approvals` row.
 *
 * @param {Row} row - The row
 * @returns {Approval} The approval
 */
export const toApproval = row => ({
  id: row.id,
  ref: row.ref,
  kind: row.kind,
  summary: summaryOf(row),
  detail: fromJson(row.detail, {}),
  ...(row.state === 'cancelled' &&
    fromJson(row.detail, {}).dismissed === true && { dismissed: true }),
  requestedBy: row.requested_by,
  ...(personId(row.requester_id) && { requesterPersonId: row.requester_id }),
  ...(row.decider_person_id && { deciderPersonId: row.decider_person_id }),
  sessionId: row.session_id ?? null,
  jobId: row.job_id ?? null,
  state: row.state,
  decidedBy: row.decided_by ?? null,
  decidedVia: row.decided_via ?? null,
  createdAt: Number(row.created_at),
  expiresAt: Number(row.expires_at),
  decidedAt: num(row.decided_at),
  serverFiled: Boolean(row.server_filed),
  ...(row.answered && { answered: answeredOf(row.answered) }),
});

/**
 * Reads an approval by id or ref.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string} idOrRef - The id, or the ref in any case
 * @returns {Promise<Row>} The approval row
 */
export const getRow = async ({ store }, idOrRef) => {
  const row = await store.get(
    'SELECT * FROM approvals WHERE id = ? OR ref = ?',
    [idOrRef, normalizeApprovalRef(idOrRef)]
  );

  if (!row) {
    throw notFound(`approval ${idOrRef} not found`);
  }

  return row;
};

/**
 * Reads an approval without exposing non-person principals.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string} idOrRef - The id or ref
 * @returns {Promise<Approval>} The approval
 */
export const get = async (deps, idOrRef) => {
  const row = await getRow(deps, idOrRef);
  return toApproval(row);
};

/**
 * Whether a caller is the one that asked for an approval, by the identity
 * stored with it (a person's, token's or session's id), never by a name: two
 * tokens may share a label. An OAuth client gets a new access token at every
 * refresh, so what one of its tokens asked is the client's: its scope names
 * the client, and no token made by hand may carry such a scope.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string} idOrRef - The id or ref
 * @param {{ principal: string, scope?: string | null }} caller - The caller's
 * own id, and the scope of its token
 * @returns {Promise<boolean | null>} Null for an approval stored without the
 * id of whoever asked
 */
export const askedBy = async (deps, idOrRef, { principal, scope }) => {
  const row = await getRow(deps, idOrRef);

  if (!row.requester_id) {
    return null;
  }

  if (
    row.requester_id === principal ||
    !scope?.startsWith(OAUTH_SCOPE_PREFIX)
  ) {
    return row.requester_id === principal;
  }

  const earlier = await deps.store.get(
    'SELECT 1 FROM api_tokens WHERE id = ? AND scope = ?',
    [row.requester_id, scope]
  );

  return Boolean(earlier);
};

/**
 * Lists approvals, newest first, a page at a time.
 *
 * @param {ServiceDeps} deps - The store
 * @param {ApprovalQuery} [query] - The filters, the page's cursor and size
 * @returns {Promise<Approval[]>} The approvals
 */
export const list = async ({ store }, query = {}) => {
  const { where, params } = whereClause(approvalConditions(query));
  const rows = await store.all(
    `SELECT * FROM approvals ${where} ORDER BY ${query.fromExpiry === undefined ? 'id DESC' : 'expires_at ASC, id ASC'} LIMIT ?`,
    [...params, clampLimit(query.limit)]
  );

  return rows.map(toApproval);
};

/**
 * Every approval about some jobs that is no longer pending, newest first, so
 * that none drops out behind newer ones.
 *
 * @param {ServiceDeps} deps - The store
 * @param {readonly string[]} jobIds - The jobs
 * @returns {Promise<Approval[]>} The approvals
 */
export const answersTo = async ({ store }, jobIds) => {
  if (!jobIds.length) {
    return [];
  }

  const rows = await store.all(
    `SELECT * FROM approvals WHERE job_id IN ${sqlList(jobIds)} AND state <> 'pending' ORDER BY id DESC`,
    [...jobIds]
  );

  return rows.map(toApproval);
};

/**
 * Approvals still pending and not yet expired, oldest first.
 *
 * @param {ServiceDeps} deps - The store and clock
 * @param {string[]|null} [projectIds] - Visible projects
 * @returns {Promise<Approval[]>} The approvals
 */
export const pending = async ({ store, clock }, projectIds) => {
  const { where, params } = whereClause([
    ["state = 'pending' AND expires_at > ?", clock.now()],
    approvalInProjects(projectIds),
  ]);
  const rows = await store.all(
    `SELECT * FROM approvals ${where} ORDER BY created_at ASC`,
    params
  );

  return rows.map(toApproval);
};

/**
 * Remembers which chat message announced an approval, so quotes and
 * reactions on it can decide it.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string} approvalId - The approval id
 * @param {string} channelId - The channel the message went to
 * @param {string} messageId - The message's id on that channel
 * @returns {Promise<void>}
 */
export const addMessage = async (
  { store },
  approvalId,
  channelId,
  messageId
) => {
  await store.run(
    `INSERT INTO approval_messages (approval_id, channel_id, message_id) VALUES (?, ?, ?)
     ON CONFLICT (channel_id, message_id) DO NOTHING`,
    [approvalId, channelId, messageId]
  );
};

/**
 * Finds the approval a chat message announced.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string} channelId - The channel
 * @param {string} messageId - The message's id on that channel
 * @returns {Promise<Approval | null>} The approval, or null
 */
export const findByMessage = async ({ store }, channelId, messageId) => {
  const row = await store.get(
    `SELECT a.* FROM approvals a JOIN approval_messages m ON m.approval_id = a.id
     WHERE m.channel_id = ? AND m.message_id = ?`,
    [channelId, messageId]
  );

  return row ? toApproval(row) : null;
};

/**
 * How many approvals are pending and not yet expired.
 *
 * @param {ServiceDeps} deps - The store and clock
 * @param {{ projectIds?: readonly string[] | null, staleDecisions?: boolean }} [query] - Only those of
 * jobs of these projects
 * @returns {Promise<number>} The count
 */
export const countPending = async ({ store, clock }, query = {}) => {
  const { where, params } = whereClause([
    ["state = 'pending' AND expires_at > ?", clock.now()],
    query.staleDecisions && [
      "kind = ? AND created_at <= ? AND COALESCE(decision_key, '') NOT LIKE ?",
      DECISION_KIND,
      clock.now() - STALE_DECISION_MS,
      `${CHECKS_KEY}%`,
    ],
    approvalInProjects(query.projectIds),
  ]);
  const row = await store.get(
    `SELECT COUNT(*) AS n FROM approvals ${where}`,
    params
  );

  return Number(row?.n ?? 0);
};
