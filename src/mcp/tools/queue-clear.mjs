import { z } from 'zod';

import { MAX_APPROVAL_WAIT_SEC } from '#api/constants.mjs';
import { DAY_MS } from '#core/constants.mjs';
import { conflict, forbidden } from '#core/errors.mjs';
import { randomToken } from '#core/ids.mjs';
import { QUEUE_CLEAR_KIND } from '#services/constants.mjs';

import { audit, defineTool, result } from './shared.mjs';

/** @import { Approval } from '#services/types.d.ts' */
/** @import { ToolCall, ToolResult } from '../types.d.ts' */

/** @typedef {{ project: string | null, state: 'queued' | 'parked' }} ClearFilter */

/**
 * How long a spent approval's claim is kept: longer than any approval lives.
 */
const ONE_SHOT_TTL_MS = 400 * DAY_MS;

/**
 * Marks an approval as spent. The lease insert is an atomic compare-and-set
 * on every store, so one approval can authorize exactly one clear even if the
 * call is retried or raced.
 *
 * @param {ToolCall} call - The caller and the services
 * @param {Approval} approval - The approval to spend
 * @returns {Promise<void>}
 */
export const consume = async (call, approval) => {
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
 * Cancels the matching jobs and audits it.
 *
 * @param {ToolCall} call - The caller and the services
 * @param {ClearFilter} filter - The project and state to clear
 * @returns {Promise<ToolResult>} How many jobs were cancelled
 */
const clearNow = async (call, filter) => {
  const cleared = await call.services.queue.clear(
    { project: filter.project ?? undefined, state: filter.state },
    call.actor
  );

  await audit(call, 'queue.clear', filter.project, {
    ...filter,
    cancelled: cleared.cancelled,
  });

  return result(`Cancelled ${cleared.cancelled} ${filter.state} job(s).`, {
    status: 'cleared',
    ...cleared,
  });
};

/**
 * Throws unless an approval was granted to this caller for exactly this
 * clear.
 *
 * @param {Approval} approval - The approval the caller presents
 * @param {ClearFilter} filter - The clear it is used for
 * @param {string} actor - The caller
 * @returns {void}
 */
const assertMatches = (approval, filter, actor) => {
  if (approval.kind !== QUEUE_CLEAR_KIND) {
    throw forbidden(`approval ${approval.ref} is not a queue clear approval`);
  }

  if (approval.requestedBy !== actor) {
    throw forbidden(`approval ${approval.ref} was requested by someone else`);
  }

  if (
    (approval.detail.project ?? null) !== filter.project ||
    approval.detail.state !== filter.state
  ) {
    throw forbidden(
      `approval ${approval.ref} was granted for a different clear`
    );
  }
};

/**
 * The answer while the approval is still pending.
 *
 * @param {Approval} approval - The pending approval
 * @returns {ToolResult} Its ref and how to proceed
 */
const pendingResult = approval =>
  result(
    `Clearing the queue needs a human's approval: ${approval.ref} is pending (expires ${new Date(approval.expiresAt).toISOString()}). Call queue_clear again with approval_ref "${approval.ref}" once it is approved.`,
    { status: 'pending', ref: approval.ref, expiresAt: approval.expiresAt }
  );

/**
 * Asks a human to approve this clear.
 *
 * @param {ToolCall} call - The caller and the services
 * @param {ClearFilter} filter - The clear to approve
 * @param {string | undefined} projectId - The project's id, if one
 * @returns {Promise<Approval>} The new approval
 */
const requestApproval = async (call, filter, projectId) => {
  const jobs = await call.services.queue.list({
    state: filter.state,
    project: projectId,
  });
  const scope = filter.project
    ? ` of project ${filter.project}`
    : ' across all projects';
  const approval = await call.services.approvals.create(
    {
      kind: QUEUE_CLEAR_KIND,
      summary: `Clear the queue: cancel ${jobs.length} ${filter.state} job(s)${scope}`,
      detail: { ...filter, count: jobs.length },
      requestedBy: call.auth.actor,
    },
    { system: true }
  );

  await audit(call, 'approval.request', approval.ref, {
    kind: QUEUE_CLEAR_KIND,
    ...filter,
  });

  return approval;
};

/**
 * The approval a non-admin clear goes through: the one presented, or a new
 * request, waited on for up to `waitSec`.
 *
 * @param {ToolCall} call - The caller and the services
 * @param
 * {{ filter: ClearFilter, projectId?: string, ref?: string, waitSec: number }}
 * clear - The clear, the approval ref presented and how long to wait
 * @returns {Promise<Approval>} The approval in its current state
 */
const approvalFor = async (call, { filter, projectId, ref, waitSec }) => {
  let approval;

  if (ref) {
    approval = await call.services.approvals.get(ref);
    assertMatches(approval, filter, call.auth.actor);
  } else {
    approval = await requestApproval(call, filter, projectId);
  }

  if (approval.state === 'pending' && waitSec > 0) {
    approval = await call.services.approvals.waitFor(
      approval.id,
      waitSec * 1000
    );
  }

  return approval;
};

export const queueClearTool = defineTool({
  name: 'queue_clear',
  title: 'Clear the queue',
  description:
    "Cancel every queued (or parked) job, optionally of one project. For the orchestrator this needs a human's " +
    'approval: the first call requests it and returns its ref (optionally waiting wait_sec for the decision); call ' +
    'again with approval_ref once approved. An approval authorizes exactly this clear, once.',
  access: 'orchestrator',
  input: z.strictObject({
    project: z.string().min(1).max(100).optional(),
    state: z.enum(['queued', 'parked']).default('queued'),
    approval_ref: z.string().min(1).max(20).optional(),
    wait_sec: z.number().int().min(0).max(MAX_APPROVAL_WAIT_SEC).default(0),
  }),
  annotations: { destructiveHint: true },
  /**
   * Runs `queue_clear`: at once for admins, else once a human approves.
   *
   * @param args - The validated input
   * @param call - The caller, its context and the services
   * @returns The text and structured result
   */
  async run(args, call) {
    let project = null;

    if (args.project) {
      project = await call.services.projects.get(args.project);
    }

    /** @type {ClearFilter} */
    const filter = { project: project?.name ?? null, state: args.state };

    if (call.auth.role === 'admin') {
      return clearNow(call, filter);
    }

    const approval = await approvalFor(call, {
      filter,
      projectId: project?.id,
      ref: args.approval_ref,
      waitSec: args.wait_sec,
    });

    if (approval.state === 'pending') {
      return pendingResult(approval);
    }

    if (approval.state !== 'approved') {
      return result(
        `Approval ${approval.ref} was ${approval.state}; the queue was not cleared.`,
        { status: approval.state, ref: approval.ref }
      );
    }

    await consume(call, approval);

    return clearNow(call, filter);
  },
});
