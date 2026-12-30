import { z } from 'zod';

import { assertMayClear } from '#api/routes/queue-controls.mjs';
import { QUEUE_CLEAR_KIND } from '#services/constants.mjs';

import { audit } from './audit.mjs';
import {
  approvedJobs,
  confirmInput,
  confirmsOwn,
  elicitConfirmation,
} from './confirm.mjs';
import { defineTool } from './definition.mjs';
import { approvalFor, onceApproved } from './gate.mjs';
import { approvalWait, confirmationRef } from './input-schemas.mjs';
import { result } from './result.mjs';

/** @import { ToolCall, ToolResult } from '../types.d.ts' */

/** @typedef {{ projectId: string | null, state: 'queued' | 'parked' }} ClearFilter */

/**
 * Cancels the matching jobs and audits it.
 *
 * @param {ToolCall} call - The caller and the services
 * @param {ClearFilter} filter - The project and state to clear
 * @param {string} expected - The approved job digest
 * @returns {Promise<ToolResult>} How many jobs were cancelled
 */
const clearNow = async (call, filter, expected) => {
  const cleared = await call.services.queue.clear(
    { project: filter.projectId ?? undefined, state: filter.state, expected },
    call.actor,
    { idOnly: true }
  );

  await audit(call, 'queue.clear', filter.projectId, {
    ...filter,
    cancelled: cleared.cancelled,
  });

  return result(`Cancelled ${cleared.cancelled} ${filter.state} job(s).`, {
    status: 'cleared',
    ...cleared,
  });
};

const clearInput = z.strictObject({
  project: z.string().min(1).max(100).optional(),
  state: z.enum(['queued', 'parked']).default('queued'),
});

export const queueClearTool = defineTool({
  name: 'queue_clear',
  title: 'Clear the queue',
  description:
    'Cancel every queued (or parked) job, optionally of one project. Always confirmed: a client that can ask its ' +
    "person (MCP elicitation) asks them; otherwise it needs a human's approval: the first call requests it and " +
    'returns its ref (optionally waiting wait_sec for the decision); call again with the same arguments and ' +
    'approval_ref once approved. An approval authorizes exactly this clear, once.',
  access: 'steer',
  input: clearInput.extend(confirmInput),
  annotations: { destructiveHint: true, openWorldHint: false },
  confirm: 'ask',
  agentView: {
    description:
      "Cancel every queued (or parked) job, optionally of one project. For the orchestrator this needs a human's " +
      'approval: the first call requests it and returns its ref (optionally waiting wait_sec for the decision); call ' +
      'again with approval_ref once approved. An approval authorizes exactly this clear, once.',
    input: clearInput.extend({
      approval_ref: confirmationRef,
      wait_sec: approvalWait,
    }),
  },
  /**
   * Runs `queue_clear` once the person at the client or a human approves.
   *
   * @param {{ approval_ref?: string; wait_sec: number; project?: string; state: "parked" | "queued" }} args - The validated input
   * @param {ToolCall} call - The caller, its context and the services
   * @returns {Promise<ToolResult>} The text and structured result
   */
  async run(args, call) {
    await assertMayClear(call.ctx, call, args.project);
    let project = null;
    if (args.project) {
      project = await call.services.projects.get(args.project);
    }
    const filter = { projectId: project?.id ?? null, state: args.state };
    const snapshot = await call.services.jobs.preview({
      project: project?.id,
      state: args.state,
    });
    const scope = project
      ? ` of project ${project.name} (${project.id})`
      : ' across all projects';
    const summary = `Clear the queue: cancel ${snapshot.count} ${args.state} job(s)${scope}`;

    let own = false;

    if (!args.approval_ref && call.elicit) {
      own = await confirmsOwn(call, filter);
    }

    if (own) {
      const confirmed = await elicitConfirmation(call, {
        tool: 'queue_clear',
        target: filter.projectId,
        summary,
      });

      return confirmed
        ? clearNow(call, filter, snapshot.expected)
        : result('Not done: the clear was not confirmed.', {
            status: 'declined',
          });
    }

    const approval = await approvalFor(call, {
      kind: QUEUE_CLEAR_KIND,
      summary,
      ref: args.approval_ref,
      projectId: filter.projectId,
      detail: { ...filter, ...snapshot },
      match: filter,
      waitSec: args.wait_sec,
    });

    return onceApproved(call, approval, {
      tool: 'queue_clear',
      /**
       * Clears only the approved jobs.
       * @returns {Promise<ToolResult>} The cancellation result for the approved selection.
       */
      act: () => clearNow(call, filter, approvedJobs(approval.detail.expected)),
    });
  },
});
