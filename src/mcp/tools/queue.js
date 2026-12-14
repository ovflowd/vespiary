import { z } from "zod";

import { conflict, forbidden } from "../../core/errors.js";
import { randomToken } from "../../core/ids.js";
import { QUEUE_CLEAR_KIND } from "../../services/approvals.js";
import { JOB_STATES } from "../../services/job-model.js";
import { enqueueSchema } from "../../services/queue.js";
import { prioritySchema } from "../../services/shared.js";
import { audit, defineTool, jobLine, jobSummary, projectNames, result } from "./shared.js";

/** @import { ToolCall } from './shared.js' */
/** @import { Approval } from '../../services/approvals.js' */

const MAX_WAIT_SEC = 3600;
const ONE_SHOT_TTL_MS = 400 * 86_400_000;

const jobId = z.string().min(1).max(100);

/**
 * Marks an approval as spent. The lease insert is an atomic compare-and-set on every store, so one approval can
 * authorize exactly one clear even if the call is retried or raced.
 * @param {ToolCall} call
 * @param {Approval} approval
 */
async function consume(call, approval) {
  const claim = await call.services.leases.acquire(`approval-use:${approval.id}`, randomToken(12), ONE_SHOT_TTL_MS);
  if (!claim.acquired) throw conflict(`approval ${approval.ref} was already used`);
}

/**
 * @param {ToolCall} call
 * @param {{ project: string | null, state: 'queued' | 'parked' }} filter
 */
async function clearNow(call, filter) {
  const cleared = await call.services.queue.clear(
    { project: filter.project ?? undefined, state: filter.state },
    call.actor,
  );
  await audit(call, "queue.clear", filter.project, { ...filter, cancelled: cleared.cancelled });
  return result(`Cancelled ${cleared.cancelled} ${filter.state} job(s).`, { status: "cleared", ...cleared });
}

/**
 * @param {Approval} approval
 * @param {{ project: string | null, state: string }} filter
 * @param {string} actor
 */
function assertMatches(approval, filter, actor) {
  if (approval.kind !== QUEUE_CLEAR_KIND) throw forbidden(`approval ${approval.ref} is not a queue clear approval`);
  if (approval.requestedBy !== actor) throw forbidden(`approval ${approval.ref} was requested by someone else`);
  if ((approval.detail.project ?? null) !== filter.project || approval.detail.state !== filter.state) {
    throw forbidden(`approval ${approval.ref} was granted for a different clear`);
  }
}

/**
 * @param {Approval} approval
 */
function pendingResult(approval) {
  return result(
    `Clearing the queue needs a human's approval: ${approval.ref} is pending (expires ${new Date(approval.expiresAt).toISOString()}). ` +
      `Call queue_clear again with approval_ref "${approval.ref}" once it is approved.`,
    { status: "pending", ref: approval.ref, expiresAt: approval.expiresAt },
  );
}

export const queueTools = [
  defineTool({
    name: "queue_list",
    title: "Queue",
    description:
      "The job queue in scheduling order (priority, then rank). Defaults to queued, leased, running and parked jobs; " +
      "pass state to see others (succeeded, failed, cancelled).",
    access: "read",
    input: z.strictObject({
      state: z.array(z.enum(JOB_STATES)).min(1).optional(),
      project: z.string().min(1).max(100).optional(),
    }),
    annotations: { readOnlyHint: true },
    async run(args, call) {
      const jobs = await call.services.queue.list({ state: args.state, project: args.project });
      const names = await projectNames(call.services);
      const lines = jobs.map((job) => jobLine(job, names));
      return result(lines.join("\n") || "The queue is empty.", { jobs: jobs.map(jobSummary) });
    },
  }),

  defineTool({
    name: "queue_enqueue",
    title: "Enqueue a job",
    description:
      "Queue a job for the swarm: a worker agent runs the prompt in its own git worktree of the project. Write the " +
      "prompt self-contained (goal, constraints, how to verify, what to report). kind=review queues an adversarial " +
      "review of parent_id's branch. mode ro gives a read-only checkout. Higher priority runs first.",
    access: "orchestrator",
    input: z.strictObject({
      project: enqueueSchema.shape.project.describe("project name or id"),
      title: enqueueSchema.shape.title,
      prompt: enqueueSchema.shape.prompt,
      kind: enqueueSchema.shape.kind,
      parent_id: jobId.optional().describe("the job this one reviews or follows up"),
      provider: enqueueSchema.shape.provider,
      model: enqueueSchema.shape.model,
      mode: enqueueSchema.shape.mode,
      base_ref: enqueueSchema.shape.baseRef.describe("branch, tag or commit to start from"),
      branch: enqueueSchema.shape.branch.describe("work branch name (default vespiary/<job id>)"),
      labels: enqueueSchema.shape.labels.describe("node labels the job needs"),
      node_affinity: enqueueSchema.shape.nodeAffinity.describe("node id that must run it"),
      priority: enqueueSchema.shape.priority,
      max_attempts: enqueueSchema.shape.maxAttempts,
    }),
    async run(args, call) {
      const job = await call.services.queue.enqueue(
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
          nodeAffinity: args.node_affinity,
          priority: args.priority,
          maxAttempts: args.max_attempts,
        },
        call.actor,
      );
      await audit(call, "queue.enqueue", job.id, { title: job.title, projectId: job.projectId, kind: job.kind });
      return result(`Queued ${job.id}: ${job.title} (${job.provider}, priority ${job.priority}).`, {
        job: jobSummary(job),
      });
    },
  }),

  defineTool({
    name: "queue_cancel",
    title: "Cancel a job",
    description: "Cancel a queued, running or parked job. A running job's process is stopped by its node.",
    access: "orchestrator",
    input: z.strictObject({ id: jobId, reason: z.string().trim().min(1).max(500).optional() }),
    annotations: { destructiveHint: true },
    async run(args, call) {
      const job = await call.services.queue.cancel(args.id, { by: call.actor.by, reason: args.reason });
      await audit(call, "job.cancel", job.id, { reason: args.reason ?? null });
      return result(`Cancelled ${job.id}.`, { job: jobSummary(job) });
    },
  }),

  defineTool({
    name: "queue_move",
    title: "Reorder a queued job",
    description:
      "Move a queued job one place up or down, or to the top or bottom of the queue. Crossing a job of another " +
      "priority takes that priority.",
    access: "orchestrator",
    input: z.strictObject({ id: jobId, to: z.enum(["up", "down", "top", "bottom"]) }),
    async run(args, call) {
      const job = await call.services.queue.move(args.id, args.to, call.actor);
      await audit(call, "job.move", job.id, { to: args.to });
      return result(`Moved ${job.id} ${args.to} (priority ${job.priority}).`, { job: jobSummary(job) });
    },
  }),

  defineTool({
    name: "queue_set_priority",
    title: "Set a job's priority",
    description: "Set the priority of a queued or parked job (higher runs first; -1000..1000).",
    access: "orchestrator",
    input: z.strictObject({ id: jobId, priority: prioritySchema }),
    annotations: { idempotentHint: true },
    async run(args, call) {
      const job = await call.services.queue.setPriority(args.id, args.priority, call.actor);
      await audit(call, "job.priority", job.id, { priority: args.priority });
      return result(`${job.id} now has priority ${job.priority}.`, { job: jobSummary(job) });
    },
  }),

  defineTool({
    name: "queue_park",
    title: "Hold a queued job",
    description: "Hold a queued job: it stays out of scheduling (parked, reason held) until queue_resume.",
    access: "orchestrator",
    input: z.strictObject({ id: jobId }),
    async run(args, call) {
      const job = await call.services.queue.park(args.id, call.actor);
      await audit(call, "job.park", job.id);
      return result(`Parked ${job.id}.`, { job: jobSummary(job) });
    },
  }),

  defineTool({
    name: "queue_resume",
    title: "Resume a parked job",
    description: "Put a parked or cancelled job back in the queue at its old place, with its attempts reset.",
    access: "orchestrator",
    input: z.strictObject({ id: jobId }),
    async run(args, call) {
      const job = await call.services.queue.resume(args.id, call.actor);
      await audit(call, "job.resume", job.id);
      return result(`Resumed ${job.id}.`, { job: jobSummary(job) });
    },
  }),

  defineTool({
    name: "job_retry",
    title: "Retry a job",
    description:
      "Queue a failed, parked or cancelled job again at the end of its priority, with a fresh attempt count.",
    access: "orchestrator",
    input: z.strictObject({ id: jobId }),
    async run(args, call) {
      const job = await call.services.queue.retry(args.id, call.actor);
      await audit(call, "job.retry", job.id);
      return result(`Requeued ${job.id}.`, { job: jobSummary(job) });
    },
  }),

  defineTool({
    name: "queue_clear",
    title: "Clear the queue",
    description:
      "Cancel every queued (or parked) job, optionally of one project. For the orchestrator this needs a human's " +
      "approval: the first call requests it and returns its ref (optionally waiting wait_sec for the decision); call " +
      "again with approval_ref once approved. An approval authorizes exactly this clear, once.",
    access: "orchestrator",
    input: z.strictObject({
      project: z.string().min(1).max(100).optional(),
      state: z.enum(["queued", "parked"]).default("queued"),
      approval_ref: z.string().min(1).max(20).optional(),
      wait_sec: z.number().int().min(0).max(MAX_WAIT_SEC).default(0),
    }),
    annotations: { destructiveHint: true },
    async run(args, call) {
      let project = null;
      if (args.project) project = await call.services.projects.get(args.project);
      const filter = { project: project?.name ?? null, state: args.state };
      if (call.auth.role === "admin") return clearNow(call, filter);

      let approval;
      if (args.approval_ref) {
        approval = await call.services.approvals.get(args.approval_ref);
        assertMatches(approval, filter, call.auth.actor);
      } else {
        const jobs = await call.services.queue.list({ state: args.state, project: project?.id });
        approval = await call.services.approvals.create(
          {
            kind: QUEUE_CLEAR_KIND,
            summary:
              `Clear the queue: cancel ${jobs.length} ${args.state} job(s)` +
              `${project ? ` of project ${project.name}` : " across all projects"}`,
            detail: { ...filter, count: jobs.length },
            requestedBy: call.auth.actor,
          },
          { system: true },
        );
        await audit(call, "approval.request", approval.ref, { kind: QUEUE_CLEAR_KIND, ...filter });
      }
      if (approval.state === "pending" && args.wait_sec > 0) {
        approval = await call.services.approvals.waitFor(approval.id, args.wait_sec * 1000);
      }
      if (approval.state === "pending") return pendingResult(approval);
      if (approval.state !== "approved") {
        return result(`Approval ${approval.ref} was ${approval.state}; the queue was not cleared.`, {
          status: approval.state,
          ref: approval.ref,
        });
      }
      await consume(call, approval);
      return clearNow(call, filter);
    },
  }),

  defineTool({
    name: "ack_jobs",
    title: "Acknowledge finished jobs",
    description:
      "Mark finished jobs as handled (results read, follow-ups queued). The waker keeps nudging until every finished " +
      "job is acknowledged; see jobs_unacked.",
    access: "orchestrator",
    input: z.strictObject({ ids: z.array(jobId).min(1).max(500) }),
    annotations: { idempotentHint: true },
    async run(args, call) {
      const acked = await call.services.jobs.ack(args.ids, call.actor);
      return result(
        acked.acked.length ? `Acknowledged ${acked.acked.join(", ")}.` : "Those jobs were already acknowledged.",
        acked,
      );
    },
  }),

  defineTool({
    name: "jobs_unacked",
    title: "Finished jobs to handle",
    description:
      "Finished jobs (succeeded, failed, cancelled, parked) not acknowledged yet, newest first, with their result " +
      "summaries. Read each result, act on it, then ack_jobs.",
    access: "read",
    input: z.strictObject({ limit: z.number().int().min(1).max(500).default(50) }),
    annotations: { readOnlyHint: true },
    async run(args, call) {
      const jobs = await call.services.jobs.unacked({ limit: args.limit });
      const names = await projectNames(call.services);
      const lines = jobs.map(
        (job) =>
          `${jobLine(job, names)}` +
          `${job.resultSummary ? `\n  result: ${job.resultSummary.replace(/\s+/g, " ").slice(0, 300)}` : ""}` +
          `${job.error ? `\n  error: ${job.error.slice(0, 300)}` : ""}`,
      );
      return result(lines.join("\n") || "Every finished job is acknowledged.", { jobs: jobs.map(jobSummary) });
    },
  }),
];
