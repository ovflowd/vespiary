import { z } from 'zod';

import { askerOf } from '#access/principal.mjs';
import { assertSeesDm, assertSeesJob } from '#api/auth/scope/visibility.mjs';
import { fileDecision } from '#git/queue/landing-decision.mjs';
import { assertRequestClaim } from '#orchestrator/request-claim.mjs';
import { decisionInput } from '#services/decision-input.mjs';

import { defineTool } from './definition.mjs';
import { result } from './result.mjs';

/** @import { ToolResult } from '../types.d.ts' */
/** @import { ToolCall } from '../types.d.ts' */

export const decisionTools = [
  defineTool({
    name: 'decision_request',
    title: 'Request a human decision',
    access: 'orchestrator',
    description:
      'Use this for every decision a human must make. Write for someone who has not followed your work: the title is one plain question, the context says what is asked and why, and each consequence says what that choice does. Use it for real choices only, not for status or notices. It files an Approval and wakes you with the chosen label and note. Park that work and continue. Context is Markdown. Set recommendation and default to option labels. Omit default to expire without selecting anything. Actions: extend_review_cap adds one review round, cancel_review stops a review series, cancel cancels a job, set_model changes a queued job’s provider or model, and resume queues a parked job again. reauthorize and accept_terms open human dialogs. A land option must name an exact tested merge queue candidate. To connect or change a chat channel, use propose_channel instead, and propose_checks to add checks to a project. Never include credentials.',
    input: decisionInput,
    annotations: { destructiveHint: false, openWorldHint: true },
    /** @param {z.output<typeof decisionInput>} args - Decision proposal
     * @param {ToolCall} call - Authenticated orchestrator
     * @returns {Promise<ToolResult>} The filed decision and its approval reference.
     */
    async run(args, call) {
      if (args.work_ref?.startsWith('r_')) {
        await assertSeesDm(call.services, call.auth, args.work_ref);
        await assertRequestClaim(
          call.services,
          call.ctx.clock,
          call.auth,
          args.work_ref
        );
      }
      const origin = {
        by: call.auth.actor,
        principal: askerOf(call.auth),
      };
      const approval = await fileDecision(call.ctx, args, origin);
      const where = approval.dismissed
        ? 'was dismissed: do not ask it again'
        : 'is waiting in Approvals';
      return result(`Decision ${approval.ref} ${where}.`, { approval });
    },
  }),
  defineTool({
    name: 'review_allowance',
    title: 'Read the review cap for a work item',
    access: 'orchestrator',
    description:
      'Read the current global review cap plus any approved one-round extensions for this job and its review series.',
    input: z.strictObject({ work_ref: z.string().min(1).max(100) }),
    annotations: { readOnlyHint: true, openWorldHint: false },
    /** @param {{ work_ref: string }} args - Work item
     * @param {ToolCall} call - Authenticated orchestrator
     * @returns {Promise<ToolResult>} The cancellation outcome for the work item.
     */
    async run(args, call) {
      await assertSeesJob(call.services, call.auth, args.work_ref);
      const allowance = await call.services.approvals.reviewAllowance(
        args.work_ref
      );
      return result(
        `Review cap: ${allowance.maxRounds} rounds (${allowance.extra} approved extensions).`,
        allowance
      );
    },
  }),
];
