import { z } from 'zod';

import { MAX_APPROVAL_WAIT_SEC } from '#api/constants.mjs';
import { QUEUE_CLEAR_KIND } from '#services/constants.mjs';

import { confirmInput, elicitConfirmation } from './confirm.mjs';
import { approvalFor, onceApproved } from './gate.mjs';
import { audit, defineTool, result } from './shared.mjs';

/** @import { ToolCall, ToolResult } from '../types.d.ts' */

/** @typedef {{ project: string | null, state: 'queued' | 'parked' }} ClearFilter */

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
 * What a clear would do, in Vespiary's words, and how many jobs it cancels.
 *
 * @param {ToolCall} call - The caller and the services
 * @param {ClearFilter} filter - The clear
 * @param {string | undefined} projectId - The project's id, if one
 * @returns {Promise<{ summary: string, count: number }>} The summary and
 * the count
 */
const describeClear = async (call, filter, projectId) => {
  const jobs = await call.services.queue.list({
    state: filter.state,
    project: projectId,
  });
  const scope = filter.project
    ? ` of project ${filter.project}`
    : ' across all projects';

  return {
    summary: `Clear the queue: cancel ${jobs.length} ${filter.state} job(s)${scope}`,
    count: jobs.length,
  };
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
      approval_ref: z.string().min(1).max(20).optional(),
      wait_sec: z.number().int().min(0).max(MAX_APPROVAL_WAIT_SEC).default(0),
    }),
  },
  /**
   * Runs `queue_clear` once the person at the client or a human approves.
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
    /**
     * Clears the queue, once confirmed.
     *
     * @returns {Promise<ToolResult>} How many jobs were cancelled
     */
    const act = () => clearNow(call, filter);

    if (args.approval_ref) {
      const approval = await approvalFor(call, {
        kind: QUEUE_CLEAR_KIND,
        detail: filter,
        ref: args.approval_ref,
        waitSec: args.wait_sec,
      });

      return onceApproved(call, approval, { tool: 'queue_clear', act });
    }

    const { summary, count } = await describeClear(call, filter, project?.id);

    if (call.elicit) {
      const confirmed = await elicitConfirmation(call, {
        tool: 'queue_clear',
        target: filter.project,
        summary,
      });

      return confirmed
        ? act()
        : result('Not done: the clear was not confirmed.', {
            status: 'declined',
          });
    }

    const approval = await approvalFor(call, {
      kind: QUEUE_CLEAR_KIND,
      summary,
      detail: { ...filter, count },
      match: filter,
      waitSec: args.wait_sec,
    });

    return onceApproved(call, approval, { tool: 'queue_clear', act });
  },
});
