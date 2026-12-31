import { z } from 'zod';

import { askerOf } from '#access/principal.mjs';
import { jobFor } from '#api/auth/guard.mjs';
import { isPerson } from '#api/auth/rights.mjs';
import { readScope, visibleApproval } from '#api/auth/scope/visibility.mjs';
import { assertMayWithdraw, deciderOf } from '#api/routes/approval-batch.mjs';
import { forbidden } from '#core/errors.mjs';
import { quoteData } from '#core/text.mjs';
import { idCursor } from '#services/input-schemas.mjs';
import { listView, viewApprovals } from '#services/list-view.mjs';

import { audit } from './audit.mjs';
import { defineTool } from './definition.mjs';
import { askedByCaller } from './gate.mjs';
import { approvalWait, jobId as jobIdInput } from './input-schemas.mjs';
import { clip, result } from './result.mjs';

/** @import { ToolCall, ToolResult } from '../types.d.ts' */
/** @import { Approval } from '#services/types.d.ts' */

const approvalRef = z.string().min(1).max(100);

/** @param {ToolCall['services']['approvals']} approvals - The queue
 * @param {Approval} approval - One that is no longer pending
 * @returns {string} What the caller may take from it */
const endedAs = (approvals, approval) => {
  const { ok, reason } = approvals.answerStands(approval);
  if (approval.state === 'approved' && !ok) {
    return `${reason}. Treat it as not approved.`;
  }
  const by = approval.decidedBy ? ` by ${approval.decidedBy}` : '';
  const ended = approval.dismissed ? 'dismissed' : approval.state;
  return `Approval ${approval.ref} was ${ended}${by}.`;
};

/**
 * One line describing an approval.
 *
 * @param {Approval} approval - The approval
 * @returns {string} Its ref, state, kind, summary and requester
 */
const approvalLine = approval =>
  `${approval.ref} [${approval.state}] (${quoteData(approval.kind)}) ${clip(approval.summary, 2000, { where: 'the Approvals page has the whole text', wrap: quoteData })}, requested by ${approval.requestedBy}`;

const requestApprovalInput = z.strictObject({
  kind: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .describe('short category, e.g. git.push, merge, delete, settings'),
  summary: z
    .string()
    .trim()
    .min(1)
    .max(2000)
    .describe('what exactly will happen if approved, and why'),
  detail: z.record(z.string(), z.unknown()).optional(),
  timeout_sec: z
    .number()
    .int()
    .min(5)
    .max(86_400)
    .optional()
    .describe('how long humans have to decide'),
  wait_sec: approvalWait,
  job_id: jobIdInput.optional(),
  session_id: z.string().min(1).max(200).optional(),
});

const approvalsPendingInput = z.strictObject({
  ref: approvalRef.optional(),
  jobId: jobIdInput.optional(),
  fromExpiry: z.number().int().nonnegative().optional(),
  before: idCursor.optional(),
  limit: z.number().int().min(1).max(1000).optional(),
  view: listView,
});

export const approvalTools = [
  defineTool({
    name: 'request_approval',
    title: 'Ask a human for approval',
    description:
      'Ask the owners/approvers to approve a risky action (merging to the main branch, force pushing, deleting data, ' +
      'spending money, changing credentials or settings). Returns the approval ref; humans answer in chat or the ' +
      "dashboard. wait_sec blocks up to that long for the decision (keep it below your MCP client's request timeout, " +
      'often 60 s); otherwise poll approvals_pending. Only proceed once the state is approved. Orchestrators use decision_request for all human choices. Keep this tool for job approvals and actions that require their own approval ref.',
    access: 'agent',
    input: requestApprovalInput,
    annotations: { destructiveHint: false, openWorldHint: true },
    /**
     * Runs `request_approval`.
     *
     * @param {z.output<typeof requestApprovalInput>} args - The validated input
     * @param {ToolCall} call - The caller, its context and the services
     * @returns {Promise<ToolResult>} The text and structured result
     */
    async run(args, call) {
      const jobId = jobFor(call.auth, args.job_id);
      let approval = await call.services.approvals.create({
        kind: args.kind,
        summary: args.summary,
        detail: args.detail ?? {},
        requestedBy: call.auth.actor,
        requesterId: askerOf(call.auth),
        sessionId: args.session_id ?? null,
        jobId,
        timeoutSec: args.timeout_sec,
      });
      await audit(call, 'approval.request', approval.ref, {
        kind: approval.kind,
        summary: approval.summary,
      });

      if (args.wait_sec > 0) {
        const remainingMs = Math.min(
          args.wait_sec * 1000,
          Math.max(0, approval.expiresAt - call.ctx.clock.now()) + 1000
        );
        approval = await call.services.approvals.waitFor(
          approval.id,
          remainingMs
        );
      }

      if (approval.state === 'pending') {
        return result(
          `Approval ${approval.ref} is pending; expires ${new Date(approval.expiresAt).toISOString()}.`,
          { approval }
        );
      }

      return result(endedAs(call.services.approvals, approval), { approval });
    },
  }),

  defineTool({
    name: 'approvals_pending',
    title: 'Pending approvals',
    description:
      "Approvals still waiting for a human decision, oldest first; pass ref to check one approval's state. Set limit to page by deadline, then pass the last expiresAt as fromExpiry and id as before. Set view to summary to leave long details, named in omitted, out of the list.",
    access: 'read',
    input: approvalsPendingInput,
    annotations: { readOnlyHint: true, openWorldHint: false },
    /**
     * Runs `approvals_pending`.
     *
     * @param {z.output<typeof approvalsPendingInput>} args - The validated input
     * @param {ToolCall} call - The caller, its context and the services
     * @returns {Promise<ToolResult>} The text and structured result
     */
    async run(args, call) {
      if (args.ref) {
        const approval = await visibleApproval(
          call.services,
          call.auth,
          args.ref
        );

        return result(approvalLine(approval), { approvals: [approval] });
      }

      const projectIds = await readScope(call.services, call.auth);
      const approvals = await (args.limit ||
      args.before ||
      args.fromExpiry !== undefined ||
      args.jobId
        ? call.services.approvals.list({
            state: 'pending',
            projectIds,
            jobId: args.jobId,
            limit: args.limit,
            before: args.before,
            fromExpiry: Math.max(
              args.fromExpiry ?? 0,
              call.ctx.clock.now() + 1
            ),
          })
        : call.services.approvals.pending(projectIds));

      return result(
        approvals.map(approvalLine).join('\n') || 'No pending approvals.',
        { approvals: viewApprovals(approvals, args.view) }
      );
    },
  }),

  defineTool({
    name: 'approval_deny',
    title: 'Deny an approval',
    description:
      'Deny a pending approval: whatever waits on it is refused. No MCP client approves one: a person approves in ' +
      'the dashboard, in chat or with `vespiary approvals approve <ref>`. Nobody denies an approval they asked ' +
      'for; withdraw it with approval_cancel instead.',
    access: 'admin',
    input: z.strictObject({ ref: approvalRef }),
    annotations: { destructiveHint: true, openWorldHint: true },
    /**
     * Runs `approval_deny`. There is no approving over MCP: a model holding
     * the token could give any confirmation the client relays, so approving
     * stays with people on the dashboard, in chat and on the CLI. Who may
     * deny, and as whom, is what the REST API allows the same caller.
     *
     * @param {{ ref: string }} args - The validated input
     * @param {ToolCall} call - The caller, its context and the services
     * @returns {Promise<ToolResult>} The text and structured result
     */
    async run(args, call) {
      const approval = await visibleApproval(
        call.services,
        call.auth,
        args.ref
      );
      const own = await askedByCaller(call, approval);

      if (own) {
        throw forbidden(
          `${approval.ref} was requested by this caller: withdraw it with approval_cancel, or let someone else decide it`
        );
      }

      const denied = await call.services.approvals.decide(approval.ref, {
        approve: false,
        by: call.auth.actor,
        principal: askerOf(call.auth),
        via: 'mcp',
        ...deciderOf(call.auth),
      });
      await audit(call, 'approval.deny', denied.ref, { kind: denied.kind });

      return result(approvalLine(denied), { approval: denied });
    },
  }),

  defineTool({
    name: 'approval_cancel',
    title: 'Withdraw an approval',
    description:
      'Withdraw a pending approval: it ends as cancelled, which counts as no for whatever waits on it. An operator ' +
      'withdraws only an approval it asked for; an admin any, as over the REST API.',
    access: 'operate',
    input: z.strictObject({ ref: approvalRef }),
    annotations: { destructiveHint: false, openWorldHint: false },
    /**
     * Runs `approval_cancel`. Withdrawing counts as no, so who may withdraw
     * someone else's approval is who may over the REST API: an admin. Any
     * caller takes back what it asked for itself, which the id stored with
     * the approval says, not the caller's name.
     *
     * @param {{ ref: string }} args - The validated input
     * @param {ToolCall} call - The caller, its context and the services
     * @returns {Promise<ToolResult>} The text and structured result
     */
    async run(args, call) {
      const approval = await visibleApproval(
        call.services,
        call.auth,
        args.ref
      );

      const own = await askedByCaller(call, approval);

      if (isPerson(call.auth)) {
        await assertMayWithdraw(call.ctx, call.auth, approval);
      } else if (call.auth.role !== 'admin' && !own) {
        throw forbidden(
          `${approval.ref} was requested by someone else: only an admin withdraws it`
        );
      }

      const cancelled = await call.services.approvals.cancel(
        approval.id,
        call.actor
      );
      await audit(call, 'approval.cancel', cancelled.ref);

      return result(approvalLine(cancelled), { approval: cancelled });
    },
  }),
];
