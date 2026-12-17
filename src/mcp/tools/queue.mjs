import { z } from 'zod';

import { forbidden, hasErrorCode } from '#core/errors.mjs';
import { enqueueFor } from '#runners/hold.mjs';
import { JOB_STATES } from '#services/constants.mjs';
import { may } from '#services/permissions.mjs';
import { enqueueSchema } from '#services/queue/manage.mjs';
import { prioritySchema } from '#services/utils.mjs';

import { queueClearTool } from './queue-clear.mjs';
import {
  audit,
  defineTool,
  jobLine,
  jobSummary,
  projectNames,
  result,
} from './shared.mjs';

/** @import { ToolCall } from '../types.d.ts' */

const jobId = z.string().min(1).max(100);

/**
 * Refuses a job for a chat request whose sender may not request jobs in the
 * project, so a person who may only ask questions cannot get work queued
 * through the orchestrator, whatever the message says.
 *
 * @param {ToolCall} call - The caller and the services
 * @param {string} requestId - The request the job does
 * @param {string} project - The project, by name or id
 * @returns {Promise<void>}
 */
const assertMayRequest = async (call, requestId, project) => {
  const request = await call.services.requests.get(requestId);

  if (!request.personId) {
    return;
  }

  try {
    await call.services.people.authorize(request.personId, 'request', {
      project,
    });
  } catch (error) {
    if (hasErrorCode(error, 'E_NOT_FOUND')) {
      throw forbidden(
        `the sender of ${requestId} is no longer a known person: no job is queued for them`
      );
    }

    throw error;
  }
};

/**
 * Refuses a job the orchestrator files as its own while chat requests from
 * people who may not request jobs in the project are open. Leaving out
 * request_id must not be a way around the sender's permissions: a message
 * from someone who may only ask could otherwise talk the orchestrator into
 * queueing the work as if nobody had asked.
 *
 * @param {ToolCall} call - The caller and the services
 * @param {string} project - The project, by name or id
 * @returns {Promise<void>}
 */
const assertNoUnauthorizedAsk = async (call, project) => {
  const open = await call.services.requests.listOpen();
  const fromPeople = open.filter(request => request.personId);

  if (fromPeople.length === 0) {
    return;
  }

  const target = await call.services.projects.get(project);
  const people = await call.services.people.list();
  const byId = new Map(people.map(person => [person.id, person]));
  const blocked = fromPeople.filter(request => {
    const person = byId.get(/** @type {string} */ (request.personId));

    return (
      !person ||
      !may(person, 'request', {
        project: { id: target.id, name: target.name },
      })
    );
  });

  if (blocked.length > 0) {
    const ids = blocked.map(request => request.id).join(', ');

    throw forbidden(
      `open chat requests from people who may not request jobs in ${target.name} are waiting (${ids}): ` +
        'pass the request_id of the request this job does, or answer and close those requests before queueing ' +
        'work of your own there'
    );
  }
};

export const queueTools = [
  defineTool({
    name: 'queue_list',
    title: 'Queue',
    description:
      'The job queue in scheduling order (priority, then rank). Defaults to queued, leased, running and parked jobs; ' +
      'pass state to see others (succeeded, failed, cancelled).',
    access: 'read',
    input: z.strictObject({
      state: z.array(z.enum(JOB_STATES)).min(1).optional(),
      project: z.string().min(1).max(100).optional(),
    }),
    annotations: { readOnlyHint: true },
    /**
     * Runs `queue_list`.
     *
     * @param args - The validated input
     * @param call - The caller, its context and the services
     * @returns The text and structured result
     */
    async run(args, call) {
      const jobs = await call.services.queue.list({
        state: args.state,
        project: args.project,
      });
      const names = await projectNames(call.services);
      const lines = jobs.map(job => jobLine(job, names));

      return result(lines.join('\n') || 'The queue is empty.', {
        jobs: jobs.map(jobSummary),
      });
    },
  }),

  defineTool({
    name: 'queue_enqueue',
    title: 'Enqueue a job',
    description:
      'Queue a job for the swarm: a worker agent runs the prompt in its own git worktree of the project. Write the ' +
      'prompt self-contained (goal, constraints, how to verify, what to report). kind=review queues an adversarial ' +
      "review of parent_id's branch. mode ro gives a read-only checkout. Higher priority runs first. For work a " +
      'chat request asked for, pass request_id.',
    access: 'orchestrator',
    input: z.strictObject({
      project: enqueueSchema.shape.project.describe('project name or id'),
      title: enqueueSchema.shape.title,
      prompt: enqueueSchema.shape.prompt,
      kind: enqueueSchema.shape.kind,
      parent_id: jobId
        .optional()
        .describe('the job this one reviews or follows up'),
      provider: enqueueSchema.shape.provider,
      model: enqueueSchema.shape.model,
      mode: enqueueSchema.shape.mode,
      base_ref: enqueueSchema.shape.baseRef.describe(
        'branch, tag or commit to start from'
      ),
      branch: enqueueSchema.shape.branch.describe(
        'work branch name (default vespiary/<job id>)'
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
    }),
    /**
     * Runs `queue_enqueue`.
     *
     * @param args - The validated input
     * @param call - The caller, its context and the services
     * @returns The text and structured result
     */
    async run(args, call) {
      if (args.request_id) {
        await assertMayRequest(call, args.request_id, args.project);
      } else if (call.auth.role !== 'admin') {
        await assertNoUnauthorizedAsk(call, args.project);
      }

      const { job, approvalRef } = await enqueueFor(
        call.services,
        call.auth,
        {
          project: args.project,
          title: args.title,
          prompt: args.prompt,
          kind: args.kind,
          parentId: args.parent_id,
          provider: args.provider,
          model: args.model,
          mode: args.mode,
          baseRef: args.base_ref,
          branch: args.branch,
          labels: args.labels,
          gpu: args.gpu,
          nodeAffinity: args.node_affinity,
          priority: args.priority,
          maxAttempts: args.max_attempts,
        },
        call.actor
      );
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
          { job: jobSummary(job), approvalRef }
        );
      }

      return result(
        `Queued ${job.id}: ${job.title} (${job.provider}, priority ${job.priority}).`,
        {
          job: jobSummary(job),
        }
      );
    },
  }),

  defineTool({
    name: 'queue_cancel',
    title: 'Cancel a job',
    description:
      "Cancel a queued, running or parked job. A running job's process is stopped by its node.",
    access: 'orchestrator',
    input: z.strictObject({
      id: jobId,
      reason: z.string().trim().min(1).max(500).optional(),
    }),
    annotations: { destructiveHint: true },
    /**
     * Runs `queue_cancel`.
     *
     * @param args - The validated input
     * @param call - The caller, its context and the services
     * @returns The text and structured result
     */
    async run(args, call) {
      const job = await call.services.queue.cancel(args.id, {
        by: call.actor.by,
        reason: args.reason,
      });
      await audit(call, 'job.cancel', job.id, { reason: args.reason ?? null });

      return result(`Cancelled ${job.id}.`, { job: jobSummary(job) });
    },
  }),

  defineTool({
    name: 'queue_move',
    title: 'Reorder a queued job',
    description:
      'Move a queued job one place up or down, or to the top or bottom of the queue. Crossing a job of another ' +
      'priority takes that priority.',
    access: 'orchestrator',
    input: z.strictObject({
      id: jobId,
      to: z.enum(['up', 'down', 'top', 'bottom']),
    }),
    /**
     * Runs `queue_move`.
     *
     * @param args - The validated input
     * @param call - The caller, its context and the services
     * @returns The text and structured result
     */
    async run(args, call) {
      const job = await call.services.queue.move(args.id, args.to, call.actor);
      await audit(call, 'job.move', job.id, { to: args.to });

      return result(`Moved ${job.id} ${args.to} (priority ${job.priority}).`, {
        job: jobSummary(job),
      });
    },
  }),

  defineTool({
    name: 'queue_set_priority',
    title: "Set a job's priority",
    description:
      'Set the priority of a queued or parked job (higher runs first; -1000..1000).',
    access: 'orchestrator',
    input: z.strictObject({ id: jobId, priority: prioritySchema }),
    annotations: { idempotentHint: true },
    /**
     * Runs `queue_set_priority`.
     *
     * @param args - The validated input
     * @param call - The caller, its context and the services
     * @returns The text and structured result
     */
    async run(args, call) {
      const job = await call.services.queue.setPriority(
        args.id,
        args.priority,
        call.actor
      );
      await audit(call, 'job.priority', job.id, { priority: args.priority });

      return result(`${job.id} now has priority ${job.priority}.`, {
        job: jobSummary(job),
      });
    },
  }),

  defineTool({
    name: 'queue_park',
    title: 'Hold a queued job',
    description:
      'Hold a queued job: it stays out of scheduling (parked, reason held) until queue_resume.',
    access: 'orchestrator',
    input: z.strictObject({ id: jobId }),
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
    name: 'queue_resume',
    title: 'Resume a parked job',
    description:
      'Put a parked or cancelled job back in the queue at its old place, with its attempts reset.',
    access: 'orchestrator',
    input: z.strictObject({ id: jobId }),
    /**
     * Runs `queue_resume`.
     *
     * @param args - The validated input
     * @param call - The caller, its context and the services
     * @returns The text and structured result
     */
    async run(args, call) {
      const job = await call.services.queue.resume(args.id, call.actor, {
        release: call.auth.role === 'admin',
      });
      await audit(call, 'job.resume', job.id);

      return result(`Resumed ${job.id}.`, { job: jobSummary(job) });
    },
  }),

  defineTool({
    name: 'job_retry',
    title: 'Retry a job',
    description:
      'Queue a failed, parked or cancelled job again at the end of its priority, with a fresh attempt count.',
    access: 'orchestrator',
    input: z.strictObject({ id: jobId }),
    /**
     * Runs `job_retry`.
     *
     * @param args - The validated input
     * @param call - The caller, its context and the services
     * @returns The text and structured result
     */
    async run(args, call) {
      const job = await call.services.queue.retry(args.id, call.actor, {
        release: call.auth.role === 'admin',
      });
      await audit(call, 'job.retry', job.id);

      return result(`Requeued ${job.id}.`, { job: jobSummary(job) });
    },
  }),

  queueClearTool,

  defineTool({
    name: 'ack_jobs',
    title: 'Acknowledge finished jobs',
    description:
      'Mark finished jobs as handled (results read, follow-ups queued). The waker keeps nudging until every finished ' +
      'job is acknowledged; see jobs_unacked.',
    access: 'orchestrator',
    input: z.strictObject({ ids: z.array(jobId).min(1).max(500) }),
    annotations: { idempotentHint: true },
    /**
     * Runs `ack_jobs`.
     *
     * @param args - The validated input
     * @param call - The caller, its context and the services
     * @returns The text and structured result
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
    annotations: { readOnlyHint: true },
    /**
     * Runs `jobs_unacked`.
     *
     * @param args - The validated input
     * @param call - The caller, its context and the services
     * @returns The text and structured result
     */
    async run(args, call) {
      const jobs = await call.services.jobs.unacked({ limit: args.limit });
      const names = await projectNames(call.services);
      const lines = jobs.map(job => {
        const summary = job.resultSummary
          ? `\n  result: ${job.resultSummary.replaceAll(/\s+/g, ' ').slice(0, 300)}`
          : '';
        const error = job.error ? `\n  error: ${job.error.slice(0, 300)}` : '';
        const push = job.pushError
          ? `\n  branch not pushed: ${job.pushError.replaceAll(/\s+/g, ' ').slice(0, 300)}`
          : '';

        return `${jobLine(job, names)}${summary}${error}${push}`;
      });

      return result(lines.join('\n') || 'Every finished job is acknowledged.', {
        jobs: jobs.map(jobSummary),
      });
    },
  }),
];
