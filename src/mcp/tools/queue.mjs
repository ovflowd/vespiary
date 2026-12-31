import { z } from 'zod';

import { isPerson } from '#api/auth/rights.mjs';
import {
  listProjectScope,
  readScope,
  withVisibleParents,
} from '#api/auth/scope/visibility.mjs';
import {
  assertMayChangeJob,
  QUEUE_RUNNERS,
  countedNew,
  mutationResult,
} from '#api/routes/queue-again.mjs';
import { assertPersonMayEnqueue } from '#api/routes/queue-enqueue.mjs';
import { enqueueWatched } from '#runners/hold.mjs';
import { JOB_STATES, QUEUE_LIST_LIMIT } from '#services/constants.mjs';
import { prioritySchema } from '#services/input-schemas.mjs';
import { enqueueSchema } from '#services/queue/enqueue.mjs';
import { gateFailureSummary } from '#web/lib/gate-failure.mjs';

import { IDEMPOTENT_WRITE } from '../constants.mjs';
import { audit } from './audit.mjs';
import {
  confirmIfPerson,
  confirmInput,
  confirmsDestructive,
} from './confirm.mjs';
import { defineTool } from './definition.mjs';
import { searchInput } from './history.mjs';
import { jobId, waitInput } from './input-schemas.mjs';
import {
  WHOLE_JOB,
  jobLine,
  jobSummary,
  projectNames,
  unpushedLine,
} from './job-view.mjs';
import { authorizeEnqueue } from './queue-authorization.mjs';
import { queueClearTool } from './queue-clear.mjs';
import { queueControlTools } from './queue-controls.mjs';
import { clip, result } from './result.mjs';

/** @import { ToolCall, ToolResult } from '../types.d.ts' */

const cancelInput = z.strictObject({
  id: jobId,
  reason: z.string().trim().min(1).max(500).optional(),
});

/**
 * What a job action does, in Vespiary's words, for the person confirming
 * it. Only people's own clients confirm, so only they pay for the lookup.
 *
 * @param {ToolCall} call - The caller and the services
 * @param {string} verb - The action, e.g. `Cancel`
 * @param {string} id - The job
 * @returns {Promise<string>} The summary
 */
const jobAction = async (call, verb, id) => {
  if (!confirmsDestructive(call.auth)) {
    return `${verb} job ${id}`;
  }

  const job = await call.services.jobs.get(id);

  return `${verb} job ${job.id} (${job.state}), titled "${clip(job.title, 120)}"`;
};

/**
 * What `queue_list` says when no job is listed: that the queue is empty only
 * when nothing narrowed it.
 *
 * @param {{ state?: string[], project?: string, search?: string }} args - The
 * filters asked for
 * @returns {string} The text
 */
const emptyQueueText = args => {
  if (args.search) {
    return `No jobs match the search "${args.search}".`;
  }

  return args.state || args.project
    ? 'No jobs match these filters.'
    : 'The queue is empty.';
};

const queueListInput = z.strictObject({
  state: z.array(z.enum(JOB_STATES)).min(1).optional(),
  project: z.string().min(1).max(100).optional(),
  search: searchInput,
  after: z.string().min(1).max(512).optional(),
  limit: z.number().int().min(1).max(QUEUE_LIST_LIMIT).optional(),
});

const queueEnqueueInput = z.strictObject({
  project: enqueueSchema.shape.project.describe('project name or id'),
  title: enqueueSchema.shape.title,
  links: enqueueSchema.shape.links,
  prompt: enqueueSchema.shape.prompt,
  kind: enqueueSchema.shape.kind,
  parent_id: jobId
    .optional()
    .describe('the job this one reviews or follows up'),
  ...waitInput,
  account_id: enqueueSchema.shape.accountId,
  account_failover: enqueueSchema.shape.accountFailover,
  provider: enqueueSchema.shape.provider,
  model: enqueueSchema.shape.model,
  effort: enqueueSchema.shape.effort,
  mode: enqueueSchema.shape.mode,
  base_ref: enqueueSchema.shape.baseRef.describe(
    'branch, tag or commit to start from'
  ),
  branch: enqueueSchema.shape.branch.describe(
    'work branch name (default vespiary/<job id>). For custom pushes choose a fresh name matching jobBranchPatterns from list_projects.'
  ),
  labels: enqueueSchema.shape.labels.describe('node labels the job needs'),
  gpu: enqueueSchema.shape.gpu.describe(
    'run on a GPU node; its containers get the GPU (adds the gpu label)'
  ),
  node_affinity: enqueueSchema.shape.nodeAffinity.describe(
    'node id that must run it'
  ),
  priority: enqueueSchema.shape.priority,
  max_attempts: enqueueSchema.shape.maxAttempts,
  request_id: z
    .string()
    .min(1)
    .max(100)
    .optional()
    .describe(
      'the request this job does; required when a chat request asked for it: Vespiary refuses the job when ' +
        'its sender may not request jobs in this project, and refuses jobs without request_id while requests ' +
        'from such senders are open'
    ),
});

export const queueTools = [
  defineTool({
    name: 'queue_list',
    title: 'Queue',
    description:
      'The job queue in scheduling order (priority, then rank). Defaults to queued, leased, running and parked jobs; ' +
      'pass state to see others (succeeded, failed, cancelled), and search to narrow by text. Pass next as after to continue.',
    access: 'read',
    input: queueListInput,
    annotations: { readOnlyHint: true, openWorldHint: false },
    /**
     * Runs `queue_list`.
     *
     * @param {z.output<typeof queueListInput>} args - The validated input
     * @param {ToolCall} call - The caller, its context and the services
     * @returns {Promise<ToolResult>} The text and structured result
     */
    async run(args, call) {
      const projectIds = await listProjectScope(
        call.services,
        call.auth,
        args.project
      );
      const { jobs: listed, ...counts } = await call.services.queue.page({
        projectIds,
        after: args.after,
        limit: args.limit,
        state: args.state,
        project: args.project,
        q: args.search,
      });
      const jobs = await withVisibleParents(call.services, call.auth, listed);
      const names = await projectNames(call.services);
      const lines = jobs.map(job => jobLine(job, names));

      return result(lines.join('\n') || emptyQueueText(args), {
        ...counts,
        jobs: jobs.map(jobSummary),
      });
    },
  }),

  defineTool({
    name: 'queue_enqueue',
    title: 'Enqueue a job',
    description:
      'Queue a job for the swarm: a worker agent runs the prompt in its own git worktree of the project. Write the ' +
      'prompt self-contained (goal, constraints, how to verify, what to report). kind=review queues a read-only ' +
      "review of parent_id's recorded commit. Reviews default to ro. With parent_id, omit branch and use ro. " +
      'Higher priority runs first. For work a chat request asked for, pass request_id.',
    access: 'steer',
    input: queueEnqueueInput,
    annotations: { destructiveHint: false, openWorldHint: false },
    /**
     * Runs `queue_enqueue`.
     *
     * @param {z.output<typeof queueEnqueueInput>} args - The validated input
     * @param {ToolCall} call - The caller, its context and the services
     * @returns {Promise<ToolResult>} The text and structured result
     */
    async run(args, call) {
      const input = {
        project: args.project,
        links: args.links,
        title: args.title,
        prompt: args.prompt,
        kind: args.kind,
        parentId: args.parent_id,
        dependsOn: args.depends_on,
        startAfter: args.start_after,
        accountId: args.account_id,
        accountFailover: args.account_failover,
        provider: args.provider,
        model: args.model,
        effort: args.effort,
        mode: args.mode,
        baseRef: args.base_ref,
        branch: args.branch,
        labels: args.labels,
        gpu: args.gpu,
        nodeAffinity: args.node_affinity,
        priority: args.priority,
        maxAttempts: args.max_attempts,
      };
      if (isPerson(call.auth) && call.auth.role !== 'admin') {
        await assertPersonMayEnqueue(call.ctx, call.auth, input);
        delete input.accountId;
        delete input.accountFailover;
      }
      const actor = await authorizeEnqueue(call, args);
      const { job, approvalRef } = await countedNew(call, input, () =>
        enqueueWatched(call.services, input, actor)
      );
      const shown = await mutationResult(call.ctx, call, job);
      await audit(call, 'queue.enqueue', job.id, {
        title: job.title,
        projectId: job.projectId,
        kind: job.kind,
        requestId: args.request_id ?? null,
        approvalRef,
      });

      if (approvalRef) {
        return result(
          `Parked ${job.id}: ${job.title}. A remote runner's request is open, so the job waits for a human to ` +
            `approve ${approvalRef}; it is queued once approved and cancelled if denied.`,
          { job: jobSummary(shown), approvalRef }
        );
      }

      return result(
        `Queued ${job.id}: ${job.title} (from ${job.baseRef ?? 'the default branch'}, ${job.provider}, priority ${job.priority}).`,
        { job: jobSummary(shown) }
      );
    },
  }),

  defineTool({
    name: 'queue_cancel',
    title: 'Cancel a job',
    description:
      "Cancel a queued, running or parked job. A running job's process is stopped by its node. The person " +
      'confirms first (or a human approves, then call again with the same arguments and approval_ref).',
    access: 'steer',
    input: cancelInput.extend(confirmInput),
    annotations: { destructiveHint: true, openWorldHint: false },
    confirm: 'ask',
    agentView: {
      description:
        "Cancel a queued, running or parked job. A running job's process is stopped by its node.",
      input: cancelInput,
    },
    /**
     * Runs `queue_cancel`.
     *
     * @param {{ approval_ref?: string; wait_sec: number; id: string; reason?: string }} args - The validated input
     * @param {ToolCall} call - The caller, its context and the services
     * @returns {Promise<ToolResult>} The text and structured result
     */
    async run(args, call) {
      await assertMayChangeJob(call.ctx, call, args.id, [...QUEUE_RUNNERS]);
      const summary = await jobAction(call, 'Cancel', args.id);
      const { projectId } = await call.services.jobs.get(args.id);

      return confirmIfPerson(call, {
        projectId,
        tool: 'queue_cancel',
        target: args.id,
        summary,
        // The summary leaves the reason out.
        whole: !args.reason,
        args: { id: args.id, reason: args.reason ?? null },
        ref: args.approval_ref,
        waitSec: args.wait_sec,
        /**
         * Cancels the job.
         *
         * @returns {Promise<ToolResult>} The text and structured result
         */
        async act() {
          const job = await call.services.queue.cancel(args.id, {
            by: call.actor.by,
            reason: args.reason,
          });
          const shown = await mutationResult(call.ctx, call, job);
          await audit(call, 'job.cancel', job.id, {
            reason: args.reason ?? null,
          });

          return result(`Cancelled ${job.id}.`, { job: jobSummary(shown) });
        },
      });
    },
  }),

  defineTool({
    name: 'queue_move',
    title: 'Reorder a queued job',
    description:
      'Move a queued job one place up or down, or to the top or bottom of the queue. Crossing a job of another ' +
      'priority takes that priority.',
    access: 'steer',
    input: z.strictObject({
      id: jobId,
      to: z.enum(['up', 'down', 'top', 'bottom']),
    }),
    annotations: { destructiveHint: false, openWorldHint: false },
    /**
     * Runs `queue_move`.
     *
     * @param {{ id: string; to: "bottom" | "down" | "top" | "up" }} args - The validated input
     * @param {ToolCall} call - The caller, its context and the services
     * @returns {Promise<ToolResult>} The text and structured result
     */
    async run(args, call) {
      await assertMayChangeJob(call.ctx, call, args.id, [...QUEUE_RUNNERS]);
      const job = await call.services.queue.move(args.id, args.to, call.actor);
      const shown = await mutationResult(call.ctx, call, job);
      await audit(call, 'job.move', job.id, { to: args.to });

      return result(`Moved ${job.id} ${args.to} (priority ${job.priority}).`, {
        job: jobSummary(shown),
      });
    },
  }),

  defineTool({
    name: 'queue_set_priority',
    title: "Set a job's priority",
    description:
      'Set the priority of a queued or parked job (higher runs first; -1000..1000).',
    access: 'steer',
    input: z.strictObject({ id: jobId, priority: prioritySchema }),
    annotations: IDEMPOTENT_WRITE,
    /**
     * Runs `queue_set_priority`.
     *
     * @param {{ id: string; priority: number }} args - The validated input
     * @param {ToolCall} call - The caller, its context and the services
     * @returns {Promise<ToolResult>} The text and structured result
     */
    async run(args, call) {
      await assertMayChangeJob(call.ctx, call, args.id, [...QUEUE_RUNNERS]);
      const job = await call.services.queue.setPriority(
        args.id,
        args.priority,
        call.actor
      );
      const shown = await mutationResult(call.ctx, call, job);
      await audit(call, 'job.priority', job.id, { priority: args.priority });

      return result(`${job.id} now has priority ${job.priority}.`, {
        job: jobSummary(shown),
      });
    },
  }),

  ...queueControlTools,

  queueClearTool,

  defineTool({
    name: 'ack_jobs',
    title: 'Acknowledge finished jobs',
    description:
      'Mark finished jobs as handled (results read, follow-ups queued). The waker keeps nudging until every finished ' +
      'job is acknowledged; see jobs_unacked.',
    access: 'orchestrator',
    input: z.strictObject({ ids: z.array(jobId).min(1).max(500) }),
    annotations: IDEMPOTENT_WRITE,
    /**
     * Runs `ack_jobs`.
     *
     * @param {{ ids: string[] }} args - The validated input
     * @param {ToolCall} call - The caller, its context and the services
     * @returns {Promise<ToolResult>} The text and structured result
     */
    async run(args, call) {
      const acked = await call.services.jobs.ack(args.ids, call.actor);

      return result(
        acked.acked.length
          ? `Acknowledged ${acked.acked.join(', ')}.`
          : 'Those jobs were already acknowledged.',
        acked
      );
    },
  }),

  defineTool({
    name: 'jobs_unacked',
    title: 'Finished jobs to handle',
    description:
      'Finished jobs (succeeded, failed, cancelled, parked) not acknowledged yet, newest first, with their result ' +
      'summaries and any branch that was not pushed. Read each result, act on it, then ack_jobs.',
    access: 'read',
    input: z.strictObject({
      limit: z.number().int().min(1).max(500).default(50),
    }),
    annotations: { readOnlyHint: true, openWorldHint: false },
    /**
     * Runs `jobs_unacked`.
     *
     * @param {{ limit: number }} args - The validated input
     * @param {ToolCall} call - The caller, its context and the services
     * @returns {Promise<ToolResult>} The text and structured result
     */
    async run(args, call) {
      const projectIds = await readScope(call.services, call.auth);
      const listed = await call.services.jobs.unacked({
        projectIds,
        limit: args.limit,
      });
      const jobs = await withVisibleParents(call.services, call.auth, listed);
      const names = await projectNames(call.services);
      const lines = jobs.map(job => {
        const summary = job.resultSummary
          ? `\n  result: ${clip(job.resultSummary.replaceAll(/\s+/g, ' '), 300, { where: 'job_result has the whole text' })}`
          : '';
        const error = job.error
          ? `\n  error: ${gateFailureSummary(job) ?? clip(job.error, 300, { where: WHOLE_JOB })}`
          : '';
        const unpushed = unpushedLine(job, 300);
        const push = unpushed ? `\n  ${unpushed}` : '';

        return `${jobLine(job, names)}${summary}${error}${push}`;
      });

      return result(lines.join('\n') || 'Every finished job is acknowledged.', {
        jobs: jobs.map(jobSummary),
      });
    },
  }),
];
