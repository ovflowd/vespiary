import { ID_PREFIX } from '#core/constants.mjs';
import { conflict, forbidden, invalid, notFound } from '#core/errors.mjs';
import { newApprovalRef, newId } from '#core/ids.mjs';
import { parseInput } from '#core/validation.mjs';
import { displayCommand } from '#security/call-text.mjs';
import { MASKED_TOKEN } from '#security/patterns.mjs';
import { toJson } from '#store/columns.mjs';
import { forUpdate } from '#store/sql.mjs';

import { expireRow } from './approval-expiry.mjs';
import { createApprovalSchema, scrubApproval } from './approval-input.mjs';
import { get } from './approval-read.mjs';
import { personPrincipal, record } from './audit.mjs';
import {
  APPROVAL_LONG_REF_LENGTH,
  APPROVAL_REF_ATTEMPTS,
  APPROVAL_SHORT_REF_ATTEMPTS,
  APPROVAL_SHORT_REF_LENGTH,
  DECISION_KIND,
  SYSTEM_APPROVAL_KINDS,
} from './constants.mjs';

/** @import { z } from 'zod' */
/** @import { Approval, ApprovalsDeps, ServiceDeps } from './types.d.ts' */

/**
 * Kinds Vespiary files and later acts on. Nobody else may create one, so what
 * humans approve under such a kind is always Vespiary's own wording of the
 * action, never a caller's.
 */
const SYSTEM_KINDS = new Set([
  ...SYSTEM_APPROVAL_KINDS,
  'approval',
  'review-cap',
]);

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
 * Masks what a caller asks for. A command that masking would hide a part of is
 * refused instead: whoever asked may run all of it after a yes. So is one
 * whose token the gate hook of an older satellite has masked itself.
 *
 * @param {z.output<typeof createApprovalSchema>} data - Validated input
 * @returns {void}
 */
const scrubRequest = data => {
  const { command } = data.detail;
  scrubApproval(data);

  if (command === undefined || command === null) {
    return;
  }
  if (typeof command !== 'string') {
    throw invalid('detail.command must be one string: the whole command');
  }
  if (
    data.detail.command !== command ||
    (data.kind === 'gate' && MASKED_TOKEN.test(command))
  ) {
    throw invalid(
      `an approver would not see the whole command, only: ${data.detail.command}. Leave out what looks like a secret`
    );
  }
  data.detail.command = displayCommand(command);
};

/** @param {ServiceDeps} deps - Transaction and audit
 * @param {z.output<typeof createApprovalSchema>} data - Stored request
 * @param {{id:string,ref:string,expiresAt:number}} receipt - Approval identity and deadline */
const announceRequest = async (deps, data, { id, ref, expiresAt }) => {
  await deps.tx.append(
    'approval.requested',
    { kind: 'approval', id },
    {
      approvalId: id,
      ref,
      kind: data.kind,
      summary: data.summary,
      requestedBy: data.requestedBy,
      jobId: data.jobId ?? null,
      expiresAt,
    }
  );
  if (data.kind === DECISION_KIND) {
    await record(deps, {
      actor: data.requestedBy,
      actorPersonId: personPrincipal(data.requesterId),
      via: 'daemon',
      action: 'decision.request',
      target: ref,
      data: { workRef: data.detail.work_ref, detected: data.detail.detected },
    });
  }
};

/** Clear an expired approval before reusing its decision key.
 * @param {ApprovalsDeps} deps - Approval store
 * @param {string|undefined} key - Decision key
 * @param {number} now - Current time */
const expireDecisionKey = async (deps, key, now) => {
  if (!key) {
    return;
  }
  const expired = await deps.store.get(
    `SELECT * FROM approvals WHERE decision_key = ? AND state = 'pending' AND expires_at <= ?${forUpdate(deps.store)}`,
    [key, now]
  );
  if (expired) {
    await expireRow(deps, expired);
  }
};

/**
 * Files an approval for humans to decide.
 *
 * @param {ApprovalsDeps} deps - The store, transactor, clock and settings
 * @param {z.input<typeof createApprovalSchema>} input - What needs approving
 * @param {{ system?: boolean, silent?: boolean, escalatedBy?: string, decisionKey?: string, reviewSeriesId?: string, decisionRecipient?: string }} [origin] - Trusted
 * daemon context for a reserved kind or an escalated decision
 * @returns {Promise<Approval>} The pending approval
 */
export const create = async (deps, input, origin = {}) => {
  const { store, tx, clock, settings } = deps;
  const data = parseInput(createApprovalSchema, input, 'approval');

  if (!origin.system) {
    scrubRequest(data);
  }
  if (SYSTEM_KINDS.has(data.kind) && !origin.system) {
    throw invalid(`approval kind ${data.kind} is reserved for Vespiary itself`);
  }

  if (data.kind === 'land' && !data.detail.queue) {
    throw forbidden('Unbound Land requests are disabled');
  }
  await assertJobExists(deps, data.jobId);

  const messaging = await settings.get('messaging');
  const timeoutMs = (data.timeoutSec ?? messaging.approvals.timeoutSec) * 1000;
  const id = newId(ID_PREFIX.approval);

  const storedId = await tx.run(async () => {
    const ref = await uniqueRef(deps);
    const now = clock.now();
    await expireDecisionKey(deps, origin.decisionKey, now);

    const inserted = await store.run(
      `INSERT INTO approvals (id, ref, kind, summary, detail, requested_by, requester_id, escalated_by, session_id, job_id, state, created_at,
         expires_at, decision_key, review_series_id, decision_recipient) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?)
         ON CONFLICT (decision_key) DO NOTHING`,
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
        origin.decisionKey ?? null,
        origin.reviewSeriesId ?? null,
        origin.decisionRecipient ?? null,
      ]
    );
    if (!inserted.changes) {
      const existing = await store.get(
        'SELECT id FROM approvals WHERE decision_key = ?',
        [origin.decisionKey ?? null]
      );
      return String(existing?.id);
    }
    if (!origin.silent) {
      await announceRequest(deps, data, {
        id,
        ref,
        expiresAt: now + timeoutMs,
      });
    }
    return id;
  });

  return get(deps, storedId);
};
