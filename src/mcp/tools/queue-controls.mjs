import { z } from 'zod';

import { enqueueWatched } from '#runners/hold.mjs';
import { accountFields } from '#services/queue/account.mjs';
import { runAgain } from '#services/queue/rerun.mjs';

import { assertNoUnauthorizedAsk } from './request-checks.mjs';
import { audit, defineTool, jobSummary, result } from './shared.mjs';

const jobId = z.string().min(1).max(100);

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
     * @param args - The validated input
     * @param call - The caller, its context and the services
     * @returns The text and structured result
     */
    async run(args, call) {
      const job = await call.services.queue.park(args.id, call.actor);
      await audit(call, 'job.park', job.id);

      return result(`Parked ${job.id}.`, { job: jobSummary(job) });
    },
  }),

  defineTool({
    name: 'job_run_again',
    title: 'Run again',
    description:
      'Resume a waiting job in place, retry with remaining attempts or queue a new job. New jobs default to automatic selection and follow queue_enqueue approval rules.',
    access: 'steer',
    input: z.strictObject({
      id: jobId,
      account_id: accountFields.accountId,
      account_failover: accountFields.accountFailover,
    }),
    annotations: { destructiveHint: false, openWorldHint: false },
    /** Run again with the same restrictions as queue_enqueue.
     * @param args - Job id
     * @param call - Caller
     */
    async run(args, call) {
      const { mode, job, approvalRef } = await runAgain(
        call.services,
        args.id,
        { actor: call.actor, keepAccount: false, ...choice(args) },
        async input => {
          if (call.auth.role !== 'admin') {
            await assertNoUnauthorizedAsk(call, input.project);
          }
          return enqueueWatched(
            call.services,
            input,
            call.auth.role === 'orchestrator'
              ? { ...call.actor, referenceScope: [] }
              : call.actor
          );
        }
      );
      await audit(call, 'job.run-again', job.id, {
        source: args.id,
        mode,
        approvalRef,
      });
      return result(
        `${mode} job ${job.id}.${approvalRef ? ` Waiting for approval ${approvalRef}` : ''}`,
        { mode, job: jobSummary(job), approvalRef }
      );
    },
  }),
  defineTool({
    name: 'queue_resume',
    title: 'Resume a parked job',
    description:
      'Put a parked or cancelled job back in the queue at its old place, with its attempts reset.',
    access: 'steer',
    input: z.strictObject({
      id: jobId,
      account_id: accountFields.accountId,
      account_failover: accountFields.accountFailover,
    }),
    annotations: { destructiveHint: false, openWorldHint: false },
    /**
     * Runs `queue_resume`.
     *
     * @param args - The validated input
     * @param call - The caller, its context and the services
     * @returns The text and structured result
     */
    async run(args, call) {
      const job = await call.services.queue.resume(
        args.id,
        call.actor,
        choice(args)
      );
      await audit(call, 'job.resume', job.id);

      return result(`Resumed ${job.id}.`, { job: jobSummary(job) });
    },
  }),

  defineTool({
    name: 'job_retry',
    title: 'Retry a job',
    description:
      'Queue a failed, parked or cancelled job again at the end of its priority, with a fresh attempt count.',
    access: 'steer',
    input: z.strictObject({
      id: jobId,
      account_id: accountFields.accountId,
      account_failover: accountFields.accountFailover,
    }),
    annotations: { destructiveHint: false, openWorldHint: false },
    /**
     * Runs `job_retry`.
     *
     * @param args - The validated input
     * @param call - The caller, its context and the services
     * @returns The text and structured result
     */
    async run(args, call) {
      const job = await call.services.queue.retry(
        args.id,
        call.actor,
        choice(args)
      );
      await audit(call, 'job.retry', job.id);

      return result(`Requeued ${job.id}.`, { job: jobSummary(job) });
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
    input: z.strictObject({
      id: jobId,
      account_id: accountFields.accountId,
      account_failover: accountFields.accountFailover,
    }),
    annotations: { destructiveHint: false, openWorldHint: false },
    /**
     * Runs `job_rerun`.
     *
     * @param args - The validated input
     * @param call - The caller, its context and the services
     * @returns The text and structured result
     */
    async run(args, call) {
      const input = await call.services.queue.rerunInput(args.id, {
        keepAccount: false,
        ...choice(args),
      });

      if (call.auth.role !== 'admin') {
        await assertNoUnauthorizedAsk(call, input.project);
      }

      const { job, approvalRef } = await enqueueWatched(
        call.services,
        input,
        call.auth.role === 'orchestrator'
          ? { ...call.actor, referenceScope: [] }
          : call.actor
      );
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
          { job: jobSummary(job), approvalRef }
        );
      }

      return result(`Queued ${job.id} as a rerun of ${args.id}.${notice}`, {
        job: jobSummary(job),
      });
    },
  }),
];

/** @param {{account_id?:string|null,account_failover?:boolean}} args - Tool options */
function choice(args) {
  return { accountId: args.account_id, accountFailover: args.account_failover };
}
