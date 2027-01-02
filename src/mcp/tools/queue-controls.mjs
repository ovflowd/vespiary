import { z } from 'zod';

import { isPerson } from '#api/auth/rights.mjs';
import {
  assertMayChangeJob,
  QUEUE_RUNNERS,
  checkAccount,
  counted,
  mutationResult,
} from '#api/routes/queue-again.mjs';
import { rerunActor } from '#api/routes/queue-links.mjs';
import { enqueueWatched } from '#runners/hold.mjs';
import { accountFields } from '#services/queue/account.mjs';
import { runAgain } from '#services/queue/rerun.mjs';

import { audit } from './audit.mjs';
import { defineTool } from './definition.mjs';
import { jobId } from './input-schemas.mjs';
import { jobSummary } from './job-view.mjs';
import { assertNoUnauthorizedAsk } from './request-checks.mjs';
import { result } from './result.mjs';

/** @import { Job } from '../../services/models.d.ts' */
/** @import { ToolCall, ToolResult } from '../types.d.ts' */

const jobAccountInput = z.strictObject({
  id: jobId,
  account_id: accountFields.accountId,
  account_failover: accountFields.accountFailover,
});

/**
 * Applies enqueue's request and reference restrictions to a rerun, including
 * the runner hold when a remote request is awaiting approval.
 * @param {ToolCall} call - Authenticated caller
 * @param {Parameters<Parameters<typeof runAgain>[3]>[0]} input - New job
 * @returns
 * {Promise<{ job: Job; approvalRef: string | null; }>}
 * The rerun and the runner approval reference, if a hold was filed.
 */
const enqueueRerun = async (call, input) => {
  if (isPerson(call.auth)) {
    const actor = await rerunActor(
      call.ctx,
      call.auth,
      call.actor,
      input.project
    );
    return enqueueWatched(call.services, input, actor);
  }
  if (call.auth.role !== 'admin') {
    await assertNoUnauthorizedAsk(call, input.project);
  }

  const actor =
    call.auth.role === 'orchestrator'
      ? { ...call.actor, referenceScope: [] }
      : call.actor;

  return enqueueWatched(call.services, input, actor);
};

/**
 * Holding, resuming, retrying and rerunning single jobs. A job held for a
 * remote runner's approval is released by that approval, or by an admin on
 * the dashboard or the CLI, never over MCP: every MCP client is a model that
 * may have read the runner's words.
 */
export const queueControlTools = [
  defineTool({
    name: 'queue_park',
    title: 'Hold a queued job',
    description:
      'Hold a queued job: it stays out of scheduling (parked, reason held) until job_run_again.',
    access: 'steer',
    input: z.strictObject({ id: jobId }),
    annotations: { destructiveHint: false, openWorldHint: false },
    /**
     * Runs `queue_park`.
     *
     * @param {{ id: string }} args - The validated input
     * @param {ToolCall} call - The caller, its context and the services
     * @returns {Promise<ToolResult>} The text and structured result
     */
    async run(args, call) {
      await assertMayChangeJob(call.ctx, call, args.id, [...QUEUE_RUNNERS]);
      const job = await call.services.queue.park(args.id, {
        ...call.actor,
        agentHold: call.auth.role === 'orchestrator',
      });
      const shown = await mutationResult(call.ctx, call, job);
      await audit(call, 'job.park', job.id);

      return result(`Parked ${job.id}.`, { job: jobSummary(shown) });
    },
  }),

  defineTool({
    name: 'job_run_again',
    title: 'Run again',
    description:
      'Resume a waiting job in place, retry with remaining attempts or queue a new job. New jobs default to automatic selection and follow queue_enqueue approval rules.',
    access: 'steer',
    input: jobAccountInput,
    annotations: { destructiveHint: false, openWorldHint: false },
    /** Run again with the same restrictions as queue_enqueue.
     * @param {z.output<typeof jobAccountInput>} args - Job id
     * @param {ToolCall} call - Caller
     * @returns {Promise<ToolResult>} The queued rerun and any pending runner approval.
     */
    async run(args, call) {
      await assertMayChangeJob(call.ctx, call, args.id);
      checkAccount(call, choice(args));
      const { mode, job, approvalRef } = await counted(call, args.id, () =>
        runAgain(
          call.services,
          args.id,
          { actor: call.actor, keepAccount: false, ...choice(args) },
          input => enqueueRerun(call, input)
        )
      );
      const shown = await mutationResult(call.ctx, call, job);
      await audit(call, 'job.run-again', job.id, {
        source: args.id,
        mode,
        approvalRef,
      });
      return result(
        `${mode} job ${job.id}.${approvalRef ? ` Waiting for approval ${approvalRef}` : ''}`,
        { mode, job: jobSummary(shown), approvalRef }
      );
    },
  }),
  defineTool({
    name: 'queue_resume',
    title: 'Resume a parked job',
    description:
      'Resume a parked or cancelled job in place. Orchestrators may release their own holds or give an offered job one attempt with its current account settings.',
    access: 'steer',
    input: jobAccountInput,
    annotations: { destructiveHint: false, openWorldHint: false },
    /**
     * Runs `queue_resume`.
     *
     * @param {z.output<typeof jobAccountInput>} args - The validated input
     * @param {ToolCall} call - The caller, its context and the services
     * @returns {Promise<ToolResult>} The text and structured result
     */
    async run(args, call) {
      await assertMayChangeJob(call.ctx, call, args.id, [...QUEUE_RUNNERS]);
      checkAccount(call, choice(args));
      const action =
        call.auth.role === 'orchestrator'
          ? call.services.queue.agentResume
          : call.services.queue.resume;
      const job = await action(args.id, call.actor, choice(args));
      const shown = await mutationResult(call.ctx, call, job);
      await audit(call, 'job.resume', job.id);

      return result(`Resumed ${job.id}.`, { job: jobSummary(shown) });
    },
  }),

  defineTool({
    name: 'job_retry',
    title: 'Retry a job',
    description:
      'Queue a failed, parked or cancelled job again at the end of its priority, with a fresh attempt count.',
    access: 'steer',
    input: jobAccountInput,
    annotations: { destructiveHint: false, openWorldHint: false },
    /**
     * Runs `job_retry`.
     *
     * @param {z.output<typeof jobAccountInput>} args - The validated input
     * @param {ToolCall} call - The caller, its context and the services
     * @returns {Promise<ToolResult>} The text and structured result
     */
    async run(args, call) {
      await assertMayChangeJob(call.ctx, call, args.id, [...QUEUE_RUNNERS]);
      checkAccount(call, choice(args));
      const job = await counted(call, args.id, () =>
        call.services.queue.retry(args.id, call.actor, choice(args))
      );
      const shown = await mutationResult(call.ctx, call, job);
      await audit(call, 'job.retry', job.id);

      return result(`Requeued ${job.id}.`, { job: jobSummary(shown) });
    },
  }),

  defineTool({
    name: 'job_rerun',
    title: 'Rerun a finished job',
    description:
      'Queue a succeeded, failed or cancelled job again as a new job with the same project, prompt and options ' +
      '(metadata.rerunOf names the original), with automatic account selection unless pinned. ' +
      'Unlike job_retry, the original job and its result stay as they are. The same checks as queue_enqueue ' +
      'without request_id apply, and a rerun can wait for a runner approval like any job you queue.',
    access: 'steer',
    input: jobAccountInput,
    annotations: { destructiveHint: false, openWorldHint: false },
    /**
     * Runs `job_rerun`.
     *
     * @param {z.output<typeof jobAccountInput>} args - The validated input
     * @param {ToolCall} call - The caller, its context and the services
     * @returns {Promise<ToolResult>} The text and structured result
     */
    async run(args, call) {
      await assertMayChangeJob(call.ctx, call, args.id);
      checkAccount(call, choice(args));
      const input = await call.services.queue.rerunInput(args.id, {
        keepAccount: false,
        ...choice(args),
      });

      const { job, approvalRef } = await counted(call, args.id, () =>
        enqueueRerun(call, input)
      );
      const shown = await mutationResult(call.ctx, call, job);
      await audit(call, 'job.rerun', job.id, {
        rerunOf: args.id,
        projectId: job.projectId,
        title: job.title,
        approvalRef,
      });

      const omitted = job.metadata.rerunIssuesOmitted;
      const notice = omitted
        ? ` Unavailable issue links omitted: ${omitted}.`
        : '';
      if (approvalRef) {
        return result(
          `Parked ${job.id}, a rerun of ${args.id}. A remote runner's request is open, so the job waits for a ` +
            `human to approve ${approvalRef}; it is queued once approved and cancelled if denied.${notice}`,
          { job: jobSummary(shown), approvalRef }
        );
      }

      return result(`Queued ${job.id} as a rerun of ${args.id}.${notice}`, {
        job: jobSummary(shown),
      });
    },
  }),
];

/**
 * Maps the tool's account selection to the queue service's release options.
 * @param {z.output<typeof jobAccountInput>} args - Validated job and account selection
 * @returns
 * {{ accountId: string | null | undefined; accountFailover: boolean | undefined; }}
 * An omitted selection stays undefined and null requests automatic assignment.
 */
const choice = ({ account_id, account_failover }) => ({
  accountId: account_id,
  accountFailover: account_failover,
});
