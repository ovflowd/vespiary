import { isDeepStrictEqual } from 'node:util';

import { ID_PREFIX } from '#core/constants.mjs';
import { conflict, forbidden, invalid, notFound } from '#core/errors.mjs';
import { newApprovalRef, newId } from '#core/ids.mjs';
import { parseInput } from '#core/validation.mjs';
import { displayCommand } from '#security/call-text.mjs';
import { MAX_APPROVAL_CHANGE } from '#security/constants.mjs';
import {
  changeSize,
  displayChange,
  editChangeSchema,
  maskChange,
} from '#security/edit-change.mjs';
import { confirmsReason } from '#security/gate-claim.mjs';
import { MASKED_TOKEN } from '#security/patterns.mjs';
import { fromJson, toJson } from '#store/columns.mjs';
import { forUpdate } from '#store/sql.mjs';
import { isGateEdit } from '#web/lib/file-edits.mjs';

import { expireRow } from './approval-expiry.mjs';
import {
  createApprovalSchema,
  gateKind,
  scrubApproval,
} from './approval-input.mjs';
import { get } from './approval-read.mjs';
import { personPrincipal, record } from './audit.mjs';
import {
  APPROVAL_LONG_REF_LENGTH,
  APPROVAL_REF_ATTEMPTS,
  APPROVAL_SHORT_REF_ATTEMPTS,
  APPROVAL_SHORT_REF_LENGTH,
  DECISION_KIND,
  GATE_OWNER_KIND,
  MAX_OPEN_ASKS,
  SYSTEM_APPROVAL_KINDS,
} from './constants.mjs';

/** @import { z } from 'zod' */
/** @import { VespiaryError } from '#core/errors.mjs' */
/** @import { EditChange } from '#security/types.d.ts' */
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
 * What the gate's question about an edit changes, as it is stored and shown.
 * The hook checked the same, but a satellite's may be older, and any agent can
 * send a request of its own.
 *
 * @param {z.output<typeof createApprovalSchema>} data - Validated input
 * @returns {EditChange | undefined} The change; none for another request, and
 * for one of an older hook, which can only be denied (`lacksChange`)
 */
const shownChange = ({ kind, detail }) => {
  const { change, command } = detail;

  if (!isGateEdit({ kind, detail }) || change === undefined) {
    return undefined;
  }

  const { data } = editChangeSchema.safeParse(change);

  if (!data || !command || displayCommand(String(command)) !== command) {
    throw invalid(
      'detail.change must say what the edit changes, and detail.command in which file, as it is shown'
    );
  }

  const shown = displayChange(data);

  if (changeSize(shown) > MAX_APPROVAL_CHANGE) {
    throw invalid(
      `the change is longer than an approver is shown (${MAX_APPROVAL_CHANGE} characters): make smaller edits`
    );
  }
  if (!isDeepStrictEqual(maskChange(shown), shown)) {
    throw invalid(
      'an approver would not see the whole change. Leave out what looks like a secret'
    );
  }

  return shown;
};

/**
 * Marks a gate question whose reason the server cannot confirm from its
 * command. Only the server sets the mark.
 *
 * @param {z.output<typeof createApprovalSchema>} data - Masked input, its
 * command as shown
 * @returns {void}
 */
const markReason = ({ kind, detail }) => {
  delete detail.unconfirmedReason;
  const gate = kind === 'gate' || kind === GATE_OWNER_KIND;

  if (gate && !confirmsReason(detail)) {
    detail.unconfirmedReason = true;
  }
};

/**
 * Masks what a caller asks for. A command that masking would hide a part of is
 * refused instead: whoever asked may run all of it after a yes. So is one
 * whose token the gate hook of an older satellite has masked itself. That hook
 * also files a question for owners as `gate`, which is put right here.
 *
 * @param {z.output<typeof createApprovalSchema>} data - Validated input
 * @returns {void}
 */
const scrubRequest = data => {
  // Before masking, which could take a reason with it.
  if (data.kind === 'gate') {
    data.kind = gateKind(data.detail);
  }
  const { command } = data.detail;
  const change = shownChange(data);
  scrubApproval(data);

  if (change) {
    data.detail.change = change;
  }

  if (command === undefined || command === null) {
    return;
  }
  if (typeof command !== 'string') {
    throw invalid('detail.command must be one string: the whole command');
  }
  if (
    data.detail.command !== command ||
    (['gate', GATE_OWNER_KIND].includes(data.kind) &&
      MASKED_TOKEN.test(command))
  ) {
    throw invalid(
      `an approver would not see the whole command, only: ${data.detail.command}. Leave out what looks like a secret`
    );
  }
  data.detail.command = displayCommand(command);
};

/**
 * Refuses one more approval when a job's agent, or a person's token, has
 * `MAX_OPEN_ASKS` open. What Vespiary files itself and what the orchestrator
 * asks is not counted: the eleventh landing that waits would fail its job, and
 * one talkative person would block everybody.
 *
 * @param {ServiceDeps} deps - The store and clock, inside the transaction
 * @param {string | undefined} asker - Who asks
 * @param {{ system?: boolean, escalatedBy?: string }} origin - Whether
 * Vespiary files it, and who passed it on
 * @returns {Promise<void>}
 * @throws {VespiaryError} `E_CONFLICT`
 */
const assertFewOpen = async ({ store, clock }, asker, origin) => {
  if (origin.system || origin.escalatedBy) {
    return;
  }

  // Locked, or two at the same time would both see the ninth.
  const token = await store.get(
    `SELECT id, role, scope, person_id FROM api_tokens WHERE id = ?${forUpdate(store)}`,
    [asker ?? '']
  );
  const ofJob = token?.role === 'agent' && token.scope?.startsWith('job:');

  if (!ofJob && !token?.person_id) {
    return;
  }

  // Each run of a job has a token of its own.
  const [askers, value] = ofJob
    ? ['SELECT id FROM api_tokens WHERE scope = ?', token.scope]
    : ['?', token.id];
  const own = [...SYSTEM_KINDS];
  const row = await store.get(
    `SELECT COUNT(*) AS n FROM approvals
      WHERE state = 'pending' AND expires_at > ? AND escalated_by IS NULL
        AND requester_id IN (${askers})
        AND kind NOT IN (${own.map(() => '?').join(', ')})`,
    [clock.now(), value, ...own]
  );

  if (Number(row?.n) >= MAX_OPEN_ASKS) {
    throw conflict(
      `${MAX_OPEN_ASKS} approvals ${ofJob ? 'this job' : 'this token'} asked for are still open: wait for an answer first`
    );
  }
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

/** Finds the same request that somebody dismissed, for as long as it would have
 * stayed open, so that whoever asks in a loop does not put it straight back. A
 * question read off the orchestrator's reply is the same one whatever stands
 * around it.
 * @param {ApprovalsDeps} deps - Approval store
 * @param {z.output<typeof createApprovalSchema>} data - What is asked now
 * @param {{ system?: boolean, repeatable?: boolean, projectId?: string }} origin
 * - Who files it, and the project of a confirmation
 * @param {number} now - Current time
 * @returns {Promise<string|undefined>} Id of the dismissed request */
const dismissedTwin = async ({ store }, data, origin, now) => {
  // What a person asks for anew, such as an upgrade, is asked anew.
  if (origin.system && !origin.repeatable) {
    return;
  }
  const rows = await store.all(
    "SELECT id, job_id, project_id, detail FROM approvals WHERE state = 'cancelled' AND kind = ? AND requested_by = ? AND summary = ? AND expires_at > ?",
    [data.kind, data.requestedBy, data.summary, now]
  );
  const asked = JSON.parse(String(toJson(data.detail)));
  const twin = rows.find(row => {
    const { dismissed, ...detail } = fromJson(row.detail, {});
    return (
      dismissed === true &&
      (row.job_id ?? null) === (data.jobId ?? null) &&
      (row.project_id ?? null) === (origin.projectId ?? null) &&
      ((asked.detected === true && detail.detected === true) ||
        isDeepStrictEqual(detail, asked))
    );
  });
  return twin?.id;
};

/** Refuses a kind this caller may not file.
 * @param {z.output<typeof createApprovalSchema>} data - What is asked
 * @param {{ system?: boolean }} origin - Who files it */
const assertKindFiled = (data, origin) => {
  if (SYSTEM_KINDS.has(data.kind) && !origin.system) {
    throw invalid(`approval kind ${data.kind} is reserved for Vespiary itself`);
  }

  if (data.kind === 'land' && !data.detail.queue) {
    throw forbidden('Unbound Land requests are disabled');
  }
};

/**
 * Files an approval for humans to decide.
 *
 * @param {ApprovalsDeps} deps - The store, transactor, clock and settings
 * @param {z.input<typeof createApprovalSchema>} input - What needs approving
 * @param {{ system?: boolean, repeatable?: boolean, silent?: boolean, escalatedBy?: string, decisionKey?: string, reviewSeriesId?: string, decisionRecipient?: string, projectId?: string }} [origin] - Trusted
 * daemon context for a reserved kind or an escalated decision, and the project
 * a confirmation without a job acts on. `repeatable` marks what a program
 * files by itself
 * @returns {Promise<Approval>} The pending approval, or the dismissed one that
 * asked the same
 */
export const create = async (deps, input, origin = {}) => {
  const { store, tx, clock, settings } = deps;
  const data = parseInput(createApprovalSchema, input, 'approval');

  if (!origin.system) {
    scrubRequest(data);
    markReason(data);
  }
  assertKindFiled(data, origin);
  await assertJobExists(deps, data.jobId);

  const messaging = await settings.get('messaging');
  const timeoutMs = (data.timeoutSec ?? messaging.approvals.timeoutSec) * 1000;
  const id = newId(ID_PREFIX.approval);

  const storedId = await tx.run(async () => {
    const now = clock.now();
    const expiresAt = now + timeoutMs;
    const twin = await dismissedTwin(deps, data, origin, now);
    if (twin) {
      return twin;
    }
    const ref = await uniqueRef(deps);
    await expireDecisionKey(deps, origin.decisionKey, now);
    await assertFewOpen(deps, data.requesterId, origin);

    const inserted = await store.run(
      `INSERT INTO approvals (id, ref, kind, summary, detail, requested_by, requester_id, escalated_by, session_id, job_id, state, created_at,
         expires_at, decision_key, review_series_id, decision_recipient, project_id, server_filed) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?)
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
        expiresAt,
        origin.decisionKey ?? null,
        origin.reviewSeriesId ?? null,
        origin.decisionRecipient ?? null,
        origin.projectId ?? null,
        origin.system ? 1 : 0,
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
      await announceRequest(deps, data, { id, ref, expiresAt });
    }
    return id;
  });

  return get(deps, storedId);
};
