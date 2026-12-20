import { ID_PREFIX } from '#core/constants.mjs';
import { conflict, forbidden, invalid, notFound } from '#core/errors.mjs';
import { newApprovalRef, newId } from '#core/ids.mjs';

import { checkSelfDecision } from './approval-decision.mjs';
import { expireRow, expireDue, waitFor } from './approval-expiry.mjs';
import { createApprovalSchema, scrubApproval } from './approval-input.mjs';
import { personId, projectOf } from './approval-query.mjs';
import {
  toApproval,
  getRow,
  get,
  list,
  pending,
  addMessage,
  findByMessage,
  countPending,
} from './approval-read.mjs';
import {
  APPROVAL_LONG_REF_LENGTH,
  APPROVAL_POLL_MS,
  APPROVAL_REF_ATTEMPTS,
  APPROVAL_SHORT_REF_ATTEMPTS,
  APPROVAL_SHORT_REF_LENGTH,
  CATALOG_APPROVAL_KINDS as catalog,
  SYSTEM_APPROVAL_KINDS,
} from './constants.mjs';
import { assertLandDecision } from './land-decision.mjs';
import { may } from './permissions.mjs';
import { settleRequest } from './request-thread.mjs';
import { assertOwnerChoice } from './review/decision.mjs';
import { bindOperations, parseInput, toJson } from './utils.mjs';

/** @import { z } from 'zod' */
/**
 * @import {
 *   Actor,
 *   Approval,
 *   ApprovalDecision,
 *   ApprovalsDeps,
 *   ApprovalsService,
 *   ServiceDeps,
 * } from './types.d.ts'
 */

/**
 * Kinds Vespiary files and later acts on. Nobody else may create one, so what
 * humans approve under such a kind is always Vespiary's own wording of the
 * action, never a caller's.
 */
const SYSTEM_KINDS = new Set(SYSTEM_APPROVAL_KINDS);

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
 * @param {{ system?: boolean, escalatedBy?: string }} [origin] - Trusted
 * daemon context for a reserved kind or an escalated decision
 * @returns {Promise<Approval>} The pending approval
 */
const create = async (deps, input, origin = {}) => {
  const { store, tx, clock, settings } = deps;
  const data = parseInput(createApprovalSchema, input, 'approval');

  if (SYSTEM_KINDS.has(data.kind) && !origin.system) {
    throw invalid(`approval kind ${data.kind} is reserved for Vespiary itself`);
  }

  if (data.kind === 'land' && !data.detail.queue) {
    throw forbidden('Unbound Land requests are disabled');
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
      `INSERT INTO approvals (id, ref, kind, summary, detail, requested_by, requester_id, escalated_by, session_id, job_id, state, created_at,
         expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
      [
        id,
        ref,
        data.kind,
        data.summary,
        toJson(data.detail),
        data.requestedBy,
        data.requesterId ?? data.requestedBy,
        origin.escalatedBy ?? null,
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
 * Records a decision on a pending approval, inside the caller's transaction.
 *
 * @param {ServiceDeps} deps - The store, transactor and clock
 * @param {Approval} approval - The pending approval
 * @param {ApprovalDecision} decision - The decision
 * @returns {Promise<void>}
 */
const recordDecision = async (deps, approval, decision) => {
  const { store, tx, clock } = deps;
  const state = decision.approve ? 'approved' : 'denied';
  const result = await store.run(
    `UPDATE approvals SET state = ?, decided_by = ?, decided_via = ?, decider_person_id = ?, decided_at = ?, detail = ?
     WHERE id = ? AND state = 'pending'`,
    [
      state,
      decision.by,
      decision.via,
      personId(decision.principal),
      clock.now(),
      toJson(
        approval.kind === 'approval'
          ? {
              ...approval.detail,
              choice: decision.approve
                ? (decision.reviewChoice ?? 'another')
                : 'cancel',
            }
          : approval.detail
      ),
      approval.id,
    ]
  );

  if (result.changes === 0) {
    throw conflict(`approval ${approval.ref} was decided concurrently`);
  }

  await settleRequest(deps, approval.ref, state, decision.by);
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
  assertLandDecision(approval, decision);
  if (catalog.includes(approval.kind) && !decision.roles.includes('owner')) {
    throw forbidden('Only owners can decide catalog approvals');
  }
  const project = await projectOf(deps, approval);

  if (!may(decision, 'approve', { project })) {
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
 * @param {ApprovalsDeps} deps - The store, transactor, clock and project settings
 * @param {string} ref - The ref (any case) or id
 * @param {ApprovalDecision} decision - The decision and who took it
 * @returns {Promise<Approval & { selfDecision: boolean }>} The decision and its audit flag
 */
const decide = async (deps, ref, decision) => {
  if (!may(decision, 'approve')) {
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

    const selfDecision = checkSelfDecision(approval, row, decision);

    await assertOwnerChoice(deps, approval, decision);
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
export const cancel = async (deps, idOrRef, actor) => {
  const { store, tx, clock } = deps;
  const approval = await get(deps, idOrRef);

  await tx.run(async () => {
    const result = await store.run(
      "UPDATE approvals SET state = 'cancelled', decided_by = ?, decider_person_id = ?, decided_at = ? WHERE id = ? AND state = 'pending'",
      [actor.by, actor.personId ?? null, clock.now(), approval.id]
    );

    if (result.changes === 0) {
      throw conflict(`approval ${approval.ref} is not pending`);
    }

    await settleRequest(deps, approval.ref, 'cancelled', actor.by);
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
 * Approvals: actions an agent or Vespiary may only take once a trusted human
 * agrees, over chat or the dashboard.
 *
 * @param {ServiceDeps} deps - The store, transactor, clock and event bus
 * @param {Pick<ApprovalsDeps,'settings'|'projects'|'kv'>} services - Current project and swarm settings
 * @param {{ pollMs?: number }} [options] - How often `waitFor` re-reads the
 * row
 * @returns The approvals service
 */
export const createApprovalsService = (
  deps,
  { settings, projects, kv },
  options = {}
) =>
  bindOperations(
    {
      ...deps,
      settings,
      projects,
      kv,
      pollMs: options.pollMs ?? APPROVAL_POLL_MS,
    },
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
      countPending,
      projectOf,
    }
  );
