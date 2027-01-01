import { askerOf } from '#access/principal.mjs';
import { isPerson } from '#api/auth/rights.mjs';
import { accessUnchanged } from '#api/auth/scope/stream-access.mjs';
import { readScope, visibleApproval } from '#api/auth/scope/visibility.mjs';
import { DAY_MS } from '#core/constants.mjs';
import { conflict, forbidden } from '#core/errors.mjs';
import { randomToken } from '#core/ids.mjs';
import { scrubRecord, scrubText } from '#core/scrub.mjs';

import { audit } from './audit.mjs';
import { isoTime, result } from './result.mjs';

/** @import { Approval } from '#services/types.d.ts' */
/** @import { ToolCall, ToolResult } from '../types.d.ts' */

/**
 * How long a spent approval's claim is kept: longer than any approval lives.
 */
const ONE_SHOT_TTL_MS = 400 * DAY_MS;

/**
 * @typedef {object} GateRequest
 * @property {string} [decisionKey] - Reuse the pending request for the same operation
 * @property {string} kind - The system approval kind
 * @property {string} [summary] - What humans are asked to approve, in
 * Vespiary's words; needed only to file a new approval
 * @property {Record<string, unknown>} detail - What the approval records
 * @property {Record<string, unknown>} [match] - The fields an approval
 * presented again must hold (default: all of `detail`)
 * @property {string} [ref] - The approval the caller presents
 * @property {number} waitSec - How long to wait for a decision
 * @property {string | null} [projectId] - The project it is about
 */

/**
 * Marks an approval as spent. The lease insert is an atomic compare-and-set
 * on every store, so one approval can authorize exactly one operation even if
 * the call is retried or raced.
 *
 * @param {ToolCall} call - The caller and the services
 * @param {Approval} approval - The approval to spend
 * @returns {Promise<void>}
 */
const consume = async (call, approval) => {
  const claim = await call.services.leases.acquire(
    `approval-use:${approval.id}`,
    randomToken(12),
    ONE_SHOT_TTL_MS
  );

  if (!claim.acquired) {
    throw conflict(`approval ${approval.ref} was already used`);
  }
};

/**
 * Whether the caller asked for an approval itself, by the id stored with it:
 * `token:<label>` names no one, since two tokens may share a label. What an
 * OAuth client asked stays its own when its access token is replaced. An
 * approval stored without that id is nobody's below an admin.
 *
 * @param {ToolCall} call - The caller and the services
 * @param {Approval} approval - The approval
 * @returns {Promise<boolean>} Whether it is the caller's own request
 */
export const askedByCaller = async (call, approval) => {
  const asked = await call.services.approvals.askedBy(approval.id, {
    // Not the person behind a token: a program never counts as whoever it
    // acts for.
    principal: askerOf(call.auth),
    scope: call.auth.scope,
  });

  return (
    asked ??
    (call.auth.role === 'admin' && approval.requestedBy === call.auth.actor)
  );
};

/**
 * Throws unless an approval is the one Vespiary filed for exactly this
 * operation, by this caller: labels do not tell, as two programs may have the
 * same one.
 *
 * @param {Approval} approval - The approval presented
 * @param {string} kind - The kind it must be
 * @param {Record<string, unknown>} match - What it must have been granted for
 * @param {boolean} own - Whether this caller asked for it
 * @returns {void}
 */
const assertMatches = (approval, kind, match, own) => {
  if (approval.kind !== kind) {
    throw forbidden(`approval ${approval.ref} is not a ${kind} approval`);
  }

  if (!own) {
    throw forbidden(`approval ${approval.ref} was requested by someone else`);
  }

  for (const [key, value] of Object.entries(match)) {
    if ((approval.detail[key] ?? null) !== (value ?? null)) {
      throw forbidden(
        `approval ${approval.ref} was granted for a different ${key}`
      );
    }
  }
};

/**
 * The approval an operation goes through: the one presented, checked
 * against the operation, or a new system approval in Vespiary's own words,
 * waited on for up to `waitSec`.
 *
 * @param {ToolCall} call - The caller and the services
 * @param {GateRequest} request - What to approve and how long to wait
 * @returns {Promise<Approval>} The approval in its current state
 */
export const approvalFor = async (call, request) => {
  let approval;

  if (request.ref) {
    approval = await visibleApproval(call.services, call.auth, request.ref);
    const own = await askedByCaller(call, approval);
    assertMatches(approval, request.kind, request.match ?? request.detail, own);
  } else {
    // Never authorize an operation by matching two redacted inputs.
    const detail = scrubRecord(request.detail);
    if (JSON.stringify(detail) !== JSON.stringify(request.detail)) {
      throw forbidden('remove credentials from the approval details');
    }
    approval = await call.services.approvals.create(
      {
        kind: request.kind,
        summary: scrubText(request.summary ?? request.kind, Infinity),
        detail,
        requestedBy: call.auth.actor,
        requesterId: askerOf(call.auth),
      },
      {
        system: true,
        repeatable: true,
        decisionKey: request.decisionKey,
        projectId: request.projectId ?? undefined,
      }
    );

    await audit(call, 'approval.request', approval.ref, {
      kind: request.kind,
      ...detail,
    });
  }

  if (approval.state === 'pending' && request.waitSec > 0) {
    approval = await call.services.approvals.waitFor(
      approval.id,
      request.waitSec * 1000
    );
  }

  return approval;
};

/**
 * A confirmation can arrive after the person lost access, or after the token
 * was revoked.
 * @param {ToolCall} call - Caller before the wait
 */
export async function assertStillAllowed({ services, auth }) {
  if (isPerson(auth) || auth.tokenId) {
    const scope = await readScope(services, auth);
    const unchanged = await accessUnchanged(services, auth, scope);
    if (!unchanged) {
      throw forbidden(
        'Access changed during confirmation. Reconnect and try again.'
      );
    }
  }
}

/**
 * Runs an operation once its approval is granted, or answers where the
 * approval stands.
 *
 * @param {ToolCall} call - The caller and the services
 * @param {Approval} approval - The approval
 * @param {{ tool: string, act: () => Promise<ToolResult> }} next - The tool
 * to call again and the operation
 * @returns {Promise<ToolResult>} The operation's result, or the approval's state
 */
export const onceApproved = async (call, approval, next) => {
  if (approval.state === 'pending') {
    return result(
      `This needs a human's approval: ${approval.ref} is pending (expires ${isoTime(approval.expiresAt)}). Once it is approved, call ${next.tool} again with the same arguments and approval_ref "${approval.ref}".`,
      { status: 'pending', ref: approval.ref, expiresAt: approval.expiresAt }
    );
  }

  if (approval.state !== 'approved') {
    return result(
      `Approval ${approval.ref} was ${approval.state}; nothing was done.`,
      { status: approval.state, ref: approval.ref }
    );
  }

  const { ok, reason } = call.services.approvals.answerStands(approval);

  if (!ok) {
    return result(`${reason}; nothing was done.`, {
      status: 'refused',
      ref: approval.ref,
    });
  }

  await assertStillAllowed(call);
  await consume(call, approval);

  return next.act();
};
