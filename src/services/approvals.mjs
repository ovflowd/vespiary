import { ID_PREFIX } from '#core/constants.mjs';
import { conflict, forbidden, invalid, notFound } from '#core/errors.mjs';
import { newApprovalRef, newId, normalizeApprovalRef } from '#core/ids.mjs';

import { createApprovalSchema, scrubApproval } from './approval-input.mjs';
import { approvalConditions } from './approval-query.mjs';
import {
  APPROVAL_LONG_REF_LENGTH,
  APPROVAL_POLL_MS,
  APPROVAL_REF_ATTEMPTS,
  APPROVAL_SHORT_REF_ATTEMPTS,
  APPROVAL_SHORT_REF_LENGTH,
  SYSTEM_APPROVAL_KINDS,
} from './constants.mjs';
import { may } from './permissions.mjs';
import {
  bindOperations,
  clampLimit,
  fromJson,
  jobInProjects,
  num,
  parseInput,
  toJson,
  whereClause,
} from './utils.mjs';

/** @import { z } from 'zod' */
/** @import { Row } from '#store/types.d.ts' */
/** @import { ApprovalQuery } from './approval-query.mjs' */
/**
 * @import {
 *   Actor,
 *   Approval,
 *   ApprovalDecision,
 *   ApprovalsDeps,
 *   ApprovalsService,
 *   ServiceDeps,
 *   SettingsService,
 * } from './types.d.ts'
 */

/**
 * Kinds Vespiary files and later acts on. Nobody else may create one, so what
 * humans approve under such a kind is always Vespiary's own wording of the
 * action, never a caller's.
 */
const SYSTEM_KINDS = new Set(SYSTEM_APPROVAL_KINDS);

/**
 * Maps an `approvals` row.
 *
 * @param {Row} row - The row
 * @returns {Approval} The approval
 */
const toApproval = row => ({
  id: row.id,
  ref: row.ref,
  kind: row.kind,
  summary: row.summary,
  detail: fromJson(row.detail, {}),
  requestedBy: row.requested_by,
  sessionId: row.session_id ?? null,
  jobId: row.job_id ?? null,
  state: row.state,
  decidedBy: row.decided_by ?? null,
  decidedVia: row.decided_via ?? null,
  createdAt: Number(row.created_at),
  expiresAt: Number(row.expires_at),
  decidedAt: num(row.decided_at),
});

/**
 * Reads an approval by id or ref.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string} idOrRef - The id, or the ref in any case
 * @returns {Promise<Row>} The approval row
 */
const getRow = async ({ store }, idOrRef) => {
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
 * Reads an approval without exposing its private requester identity.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string} idOrRef - The id or ref
 * @returns {Promise<Approval>} The approval
 */
const get = async (deps, idOrRef) => {
  const row = await getRow(deps, idOrRef);
  return toApproval(row);
};

/**
 * Picks a ref no approval uses yet: short ones first, longer ones once those
 * keep colliding.
 *
 * @param {ServiceDeps} deps - The store
 * @returns {Promise<string>} The ref
 */
const uniqueRef = async ({ store }) => {
  for (let attempt = 0; attempt < APPROVAL_REF_ATTEMPTS; attempt++) {
    const ref = newApprovalRef(
      attempt < APPROVAL_SHORT_REF_ATTEMPTS
        ? APPROVAL_SHORT_REF_LENGTH
        : APPROVAL_LONG_REF_LENGTH
    );
    const existing = await store.get('SELECT id FROM approvals WHERE ref = ?', [
      ref,
    ]);

    if (!existing) {
      return ref;
    }
  }

  throw conflict('could not allocate an approval ref');
};

/**
 * Expires a pending approval.
 *
 * @param {ServiceDeps} deps - The store, transactor and clock
 * @param {Row} row - The approval's row
 * @returns {Promise<boolean>} Whether this call expired it
 */
const expireRow = async ({ store, tx, clock }, row) => {
  const result = await store.run(
    "UPDATE approvals SET state = 'expired', decided_at = ? WHERE id = ? AND state = 'pending'",
    [clock.now(), row.id]
  );

  if (result.changes === 0) {
    return false;
  }

  await tx.append(
    'approval.expired',
    { kind: 'approval', id: row.id },
    { approvalId: row.id, ref: row.ref, kind: row.kind }
  );

  return true;
};

/**
 * Rejects a job id that does not exist.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string | null | undefined} jobId - The job the approval is for
 * @returns {Promise<void>}
 */
const assertJobExists = async ({ store }, jobId) => {
  if (!jobId) {
    return;
  }

  const job = await store.get('SELECT id FROM jobs WHERE id = ?', [jobId]);

  if (!job) {
    throw notFound(`job ${jobId} not found`);
  }
};

/**
 * Files an approval for humans to decide.
 *
 * @param {ApprovalsDeps} deps - The store, transactor, clock and settings
 * @param {z.input<typeof createApprovalSchema>} input - What needs approving
 * @param {{ system?: boolean }} [origin] - `system` only from Vespiary's own
 * code, to file a reserved kind
 * @returns {Promise<Approval>} The pending approval
 */
const create = async (deps, input, origin = {}) => {
  const { store, tx, clock, settings } = deps;
  const data = parseInput(createApprovalSchema, input, 'approval');

  if (SYSTEM_KINDS.has(data.kind) && !origin.system) {
    throw invalid(`approval kind ${data.kind} is reserved for Vespiary itself`);
  }

  if (!origin.system) {
    scrubApproval(data);
  }
  await assertJobExists(deps, data.jobId);

  const messaging = await settings.get('messaging');
  const timeoutMs = (data.timeoutSec ?? messaging.approvals.timeoutSec) * 1000;
  const id = newId(ID_PREFIX.approval);

  await tx.run(async () => {
    const ref = await uniqueRef(deps);
    const now = clock.now();

    await store.run(
      `INSERT INTO approvals (id, ref, kind, summary, detail, requested_by, requester_id, session_id, job_id, state, created_at,
         expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
      [
        id,
        ref,
        data.kind,
        data.summary,
        toJson(data.detail),
        data.requestedBy,
        data.requesterId ?? data.requestedBy,
        data.sessionId ?? null,
        data.jobId ?? null,
        now,
        now + timeoutMs,
      ]
    );
    await tx.append(
      'approval.requested',
      { kind: 'approval', id },
      {
        approvalId: id,
        ref,
        kind: data.kind,
        summary: data.summary,
        requestedBy: data.requestedBy,
        jobId: data.jobId ?? null,
        expiresAt: now + timeoutMs,
      }
    );
  });

  return get(deps, id);
};

/**
 * Lists approvals, newest first, a page at a time.
 *
 * @param {ServiceDeps} deps - The store
 * @param {ApprovalQuery} [query] - The filters, the page's cursor and size
 * @returns {Promise<Approval[]>} The approvals
 */
const list = async ({ store }, query = {}) => {
  const { where, params } = whereClause(approvalConditions(query));
  const rows = await store.all(
    `SELECT * FROM approvals ${where} ORDER BY id DESC LIMIT ?`,
    [...params, clampLimit(query.limit)]
  );

  return rows.map(toApproval);
};

/**
 * Approvals still pending and not yet expired, oldest first.
 *
 * @param {ServiceDeps} deps - The store and clock
 * @returns {Promise<Approval[]>} The approvals
 */
const pending = async ({ store, clock }) => {
  const rows = await store.all(
    "SELECT * FROM approvals WHERE state = 'pending' AND expires_at > ? ORDER BY created_at ASC",
    [clock.now()]
  );

  return rows.map(toApproval);
};

/**
 * Records a decision on a pending approval, inside the caller's transaction.
 *
 * @param {ServiceDeps} deps - The store, transactor and clock
 * @param {Approval} approval - The pending approval
 * @param {ApprovalDecision} decision - The decision
 * @returns {Promise<void>}
 */
const recordDecision = async ({ store, tx, clock }, approval, decision) => {
  const state = decision.approve ? 'approved' : 'denied';
  const result = await store.run(
    `UPDATE approvals SET state = ?, decided_by = ?, decided_via = ?, decided_at = ?
     WHERE id = ? AND state = 'pending'`,
    [state, decision.by, decision.via, clock.now(), approval.id]
  );

  if (result.changes === 0) {
    throw conflict(`approval ${approval.ref} was decided concurrently`);
  }

  await tx.append(
    'approval.decided',
    { kind: 'approval', id: approval.id },
    {
      approvalId: approval.id,
      ref: approval.ref,
      kind: approval.kind,
      approved: decision.approve,
      state,
      by: decision.by,
      via: decision.via,
      jobId: approval.jobId,
    }
  );
};

/**
 * The project an approval is about: its job's, or null for one tied to no
 * job.
 *
 * @param {ServiceDeps} deps - The store
 * @param {Approval} approval - The approval
 * @returns {Promise<{ id: string, name: string } | null>} The project
 */
const projectOf = async ({ store }, approval) => {
  if (!approval.jobId) {
    return null;
  }

  const row = await store.get(
    'SELECT p.id, p.name FROM jobs j JOIN projects p ON p.id = j.project_id WHERE j.id = ?',
    [approval.jobId]
  );

  return row ? { id: row.id, name: row.name } : null;
};

/**
 * Refuses a decider whose projects leave this approval out (an approval tied
 * to no job needs every project).
 *
 * @param {ServiceDeps} deps - The store
 * @param {Approval} approval - The approval
 * @param {ApprovalDecision} decision - Who decides, with roles and
 * permissions
 * @returns {Promise<void>}
 */
const assertMayDecide = async (deps, approval, decision) => {
  const decider = {
    roles: decision.roles,
    permissions: decision.permissions ?? null,
  };
  const project = await projectOf(deps, approval);

  if (!may(decider, 'approve', { project })) {
    throw forbidden(
      `${decision.by} may not decide approvals ${project ? `for ${project.name}` : 'outside their projects'}`
    );
  }
};

/**
 * Approves or denies an approval. Only a pending, unexpired approval can be
 * decided, and only by someone allowed to approve for its project (owners,
 * approvers, or whoever their own permissions allow); one found expired is
 * marked so and refused.
 *
 * @param {ServiceDeps} deps - The store, transactor and clock
 * @param {string} ref - The ref (any case) or id
 * @param {ApprovalDecision} decision - The decision and who took it
 * @returns {Promise<Approval & { selfDecision: boolean }>} The decision and its audit flag
 */
const decide = async (deps, ref, decision) => {
  if (
    !may(
      { roles: decision.roles, permissions: decision.permissions ?? null },
      'approve'
    )
  ) {
    throw forbidden('only owners and approvers can decide approvals');
  }

  const decided = await deps.tx.run(async () => {
    const row = await getRow(deps, ref);
    const approval = toApproval(row);

    await assertMayDecide(deps, approval, decision);

    if (approval.state !== 'pending') {
      throw conflict(`approval ${approval.ref} is already ${approval.state}`);
    }

    if (approval.expiresAt <= deps.clock.now()) {
      await expireRow(deps, approval);

      return { expired: approval.ref };
    }

    const selfDecision = row.requester_id
      ? row.requester_id === (decision.principal ?? decision.by)
      : approval.requestedBy === decision.by;
    if (selfDecision && !decision.interactive) {
      throw forbidden('requesters cannot decide their own approvals');
    }

    await recordDecision(deps, approval, decision);

    return { id: approval.id, selfDecision };
  });

  if ('expired' in decided) {
    throw conflict(`approval ${decided.expired} has expired`);
  }

  const approval = await get(deps, decided.id);
  return { ...approval, selfDecision: decided.selfDecision };
};

/**
 * Withdraws a pending approval.
 *
 * @param {ServiceDeps} deps - The store, transactor and clock
 * @param {string} idOrRef - The id or ref
 * @param {Actor} actor - Who withdrew it
 * @returns {Promise<Approval>} The cancelled approval
 */
const cancel = async (deps, idOrRef, actor) => {
  const { store, tx, clock } = deps;
  const approval = await get(deps, idOrRef);

  await tx.run(async () => {
    const result = await store.run(
      "UPDATE approvals SET state = 'cancelled', decided_by = ?, decided_at = ? WHERE id = ? AND state = 'pending'",
      [actor.by, clock.now(), approval.id]
    );

    if (result.changes === 0) {
      throw conflict(`approval ${approval.ref} is not pending`);
    }

    await tx.append(
      'approval.decided',
      { kind: 'approval', id: approval.id },
      {
        approvalId: approval.id,
        ref: approval.ref,
        kind: approval.kind,
        approved: false,
        state: 'cancelled',
        by: actor.by,
      }
    );
  });

  return get(deps, approval.id);
};

/**
 * Expires every pending approval past its deadline.
 *
 * @param {ServiceDeps} deps - The store, transactor and clock
 * @returns {Promise<string[]>} The ids this call expired
 */
const expireDue = deps =>
  deps.tx.run(async () => {
    const rows = await deps.store.all(
      "SELECT * FROM approvals WHERE state = 'pending' AND expires_at <= ?",
      [deps.clock.now()]
    );
    /** @type {string[]} */
    const expired = [];

    for (const row of rows) {
      const done = await expireRow(deps, row);

      if (done) {
        expired.push(row.id);
      }
    }

    return expired;
  });

/**
 * Resolves once the approval leaves `pending`, or with it still pending
 * after `timeoutMs`. Wakes on the local bus and also polls the row, so a
 * decision taken on another node is seen without the event tail.
 *
 * @param {ApprovalsDeps} deps - The store, transactor, clock, event bus and
 * poll interval
 * @param {string} idOrRef - The id or ref
 * @param {number} timeoutMs - How long to wait at most
 * @returns {Promise<Approval>} The approval as last read
 */
const waitFor = async (deps, idOrRef, timeoutMs) => {
  const deadline = Date.now() + Math.max(0, timeoutMs);
  let approval = await get(deps, idOrRef);

  while (approval.state === 'pending') {
    if (approval.expiresAt <= deps.clock.now()) {
      await expireDue(deps);
      approval = await get(deps, approval.id);
      break;
    }

    const remaining = deadline - Date.now();

    if (remaining <= 0) {
      break;
    }

    const target = approval.id;

    await deps.events.waitFor(
      'approval.*',
      event =>
        event.subjectId === target && event.type !== 'approval.requested',
      Math.min(deps.pollMs, remaining)
    );
    approval = await get(deps, target);
  }

  return approval;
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
const addMessage = async ({ store }, approvalId, channelId, messageId) => {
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
const findByMessage = async ({ store }, channelId, messageId) => {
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
 * @param {{ projectIds?: readonly string[] | null }} [query] - Only those of
 * jobs of these projects
 * @returns {Promise<number>} The count
 */
const countPending = async ({ store, clock }, query = {}) => {
  const { where, params } = whereClause([
    ["state = 'pending' AND expires_at > ?", clock.now()],
    jobInProjects('job_id', query.projectIds),
  ]);
  const row = await store.get(
    `SELECT COUNT(*) AS n FROM approvals ${where}`,
    params
  );

  return Number(row?.n ?? 0);
};

/**
 * Approvals: actions an agent or Vespiary may only take once a trusted human
 * agrees, over chat or the dashboard.
 *
 * @param {ServiceDeps} deps - The store, transactor, clock and event bus
 * @param {{ settings: SettingsService }} services - The settings service
 * @param {{ pollMs?: number }} [options] - How often `waitFor` re-reads the
 * row
 * @returns The approvals service
 */
export const createApprovalsService = (deps, { settings }, options = {}) =>
  bindOperations(
    { ...deps, settings, pollMs: options.pollMs ?? APPROVAL_POLL_MS },
    {
      get,
      create,
      list,
      pending,
      decide,
      cancel,
      expireDue,
      waitFor,
      addMessage,
      findByMessage,
      projectOf,
      countPending,
    }
  );
