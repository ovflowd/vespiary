import { z } from "zod";

import { clusterView } from "../../cluster/health.js";
import { startOfUtcDay } from "../../core/clock.js";
import { invalid } from "../../core/errors.js";
import { parseSince } from "../../core/time.js";
import { boardTextSchema } from "../../services/board.js";
import { ACTIVE_STATES } from "../../services/job-model.js";
import { USAGE_GROUPS } from "../../services/usage.js";
import { ago, clip, defineTool, isoTime, jobLine, jobSummary, projectNames, result } from "./shared.js";

/** @import { ToolCall } from './shared.js' */
/** @import { UsageTotals } from '../../services/usage.js' */

const QUEUE_HEAD = 10;
const UNACKED_SHOWN = 20;

/** @param {number} value */
const tokens = (value) => (value >= 10_000 ? `${Math.round(value / 1000)}k` : String(value));

/** @param {UsageTotals} totals */
const usageLine = (totals) =>
  `${tokens(totals.inputTokens)} in / ${tokens(totals.outputTokens)} out / ${tokens(totals.cacheReadTokens)} cache read` +
  (totals.costUsd > 0 ? `, $${totals.costUsd.toFixed(2)}` : "");

/**
 * Everything an orchestrator or a human needs at a glance, read live from the store.
 * @param {ToolCall} call
 */
export async function liveSnapshot(call) {
  const { services, ctx } = call;
  const now = ctx.clock.now();
  const counts = await services.jobs.counts();
  const active = await services.queue.list({ state: [...ACTIVE_STATES] });
  const queued = await services.queue.list({ state: "queued" });
  const parked = await services.queue.list({ state: "parked" });
  const approvals = await services.approvals.pending();
  const openRequests = await services.requests.countOpen();
  const unacked = await services.jobs.unacked({ limit: UNACKED_SHOWN });
  const usageToday = await services.usage.totals({ since: startOfUtcDay(now) });
  const orchestrator = await services.eventsLog.latest("orchestrator.state");
  const cluster = await clusterView(ctx);
  const board = await services.board.get();
  /** @type {Record<string, string>} */
  const progress = {};
  for (const job of active) {
    const event = await services.eventsLog.latest("job.progress", { subjectId: job.id });
    if (event && typeof event.data.text === "string") progress[job.id] = event.data.text;
  }
  return {
    now,
    node: { id: ctx.nodeId, mode: ctx.config.cluster.mode, leader: ctx.isLeader() },
    leader: cluster.leader,
    orchestrator: orchestrator
      ? { state: orchestrator.data.state ?? "unknown", at: orchestrator.at, nodeId: orchestrator.nodeId }
      : { state: "unknown", at: null, nodeId: null },
    jobs: counts,
    running: active.map((job) => ({ ...jobSummary(job), progress: progress[job.id] ?? null })),
    queueHead: queued.slice(0, QUEUE_HEAD).map(jobSummary),
    parked: parked.map(jobSummary),
    unacked: unacked.map((job) => ({ id: job.id, title: job.title, state: job.state, finishedAt: job.finishedAt })),
    approvals: approvals.map((approval) => ({
      ref: approval.ref,
      kind: approval.kind,
      summary: approval.summary,
      expiresAt: approval.expiresAt,
    })),
    requests: { open: openRequests },
    usageToday,
    nodes: cluster.nodes.map((node) => ({
      id: node.id,
      name: node.name,
      role: node.role,
      health: node.health,
      leader: node.leader,
      lastSeenAt: node.lastSeenAt,
      capacity: node.capacity,
    })),
    board: { updatedAt: board.updatedAt, updatedBy: board.updatedBy },
  };
}

/**
 * @param {Awaited<ReturnType<typeof liveSnapshot>>} snapshot
 * @param {Map<string, string>} names
 */
function renderSnapshot(snapshot, names) {
  const { now } = snapshot;
  const lines = [
    `# Vespiary live status (${isoTime(now)})`,
    `Orchestrator: ${snapshot.orchestrator.state}${snapshot.orchestrator.at ? ` (${ago(snapshot.orchestrator.at, now)})` : ""}` +
      ` | leader: ${snapshot.leader ? snapshot.leader.nodeId : "none"} | this node: ${snapshot.node.id}`,
    `Jobs: ${
      Object.entries(snapshot.jobs)
        .filter(([, n]) => n > 0)
        .map(([state, n]) => `${n} ${state}`)
        .join(", ") || "none"
    }`,
    `Open requests: ${snapshot.requests.open} | pending approvals: ${snapshot.approvals.length} | ` +
      `unacknowledged finished jobs: ${snapshot.unacked.length}`,
    `Tokens today: ${usageLine(snapshot.usageToday)}`,
  ];
  if (snapshot.running.length > 0) {
    lines.push("", "## Running");
    for (const job of snapshot.running) {
      lines.push(jobLine(job, names));
      if (job.progress) lines.push(`  progress: ${clip(job.progress, 200)}`);
    }
  }
  if (snapshot.queueHead.length > 0) {
    lines.push("", `## Queue (next ${snapshot.queueHead.length})`);
    for (const job of snapshot.queueHead) lines.push(jobLine(job, names));
  }
  if (snapshot.parked.length > 0) {
    lines.push("", "## Parked");
    for (const job of snapshot.parked) {
      lines.push(`${jobLine(job, names)}${job.error ? `: ${clip(job.error, 160)}` : ""}`);
    }
  }
  if (snapshot.unacked.length > 0) {
    lines.push("", "## Finished, not acknowledged (ack_jobs)");
    for (const job of snapshot.unacked) lines.push(`- ${job.id} [${job.state}] ${clip(job.title, 120)}`);
  }
  if (snapshot.approvals.length > 0) {
    lines.push("", "## Pending approvals");
    for (const approval of snapshot.approvals) {
      lines.push(`- ${approval.ref} (${approval.kind}): ${clip(approval.summary, 200)}`);
    }
  }
  lines.push("", "## Nodes");
  for (const node of snapshot.nodes) {
    lines.push(
      `- ${node.name} (${node.id}, ${node.role}${node.leader ? ", leader" : ""}): ${node.health}, seen ${ago(node.lastSeenAt, now)}`,
    );
  }
  return lines.join("\n");
}

export const statusTools = [
  defineTool({
    name: "get_status",
    title: "Status board",
    description:
      "Read the orchestrator's latest published status board (what it is working on, blockers, next steps) and how old it is.",
    access: "worker",
    input: z.strictObject({}),
    annotations: { readOnlyHint: true },
    async run(_args, call) {
      const board = await call.services.board.get();
      const now = call.ctx.clock.now();
      const header = board.updatedAt ? `(published ${ago(board.updatedAt, now)} by ${board.updatedBy})` : "";
      return result(board.text ? `${header}\n${board.text}` : "No status published yet.", {
        text: board.text,
        updatedAt: board.updatedAt,
        updatedBy: board.updatedBy,
      });
    },
  }),

  defineTool({
    name: "get_live_status",
    title: "Live status",
    description:
      "Live facts read now: orchestrator state, leader node, job counts, running jobs with their latest progress, the " +
      "head of the queue, parked jobs, finished jobs not yet acknowledged, pending approvals, open requests, token " +
      "usage today and node health. Read-only.",
    access: "read",
    input: z.strictObject({
      format: z
        .enum(["markdown", "json"])
        .default("markdown")
        .describe("markdown for reading, json for the raw snapshot"),
    }),
    annotations: { readOnlyHint: true },
    async run(args, call) {
      const snapshot = await liveSnapshot(call);
      if (args.format === "json") return result(JSON.stringify(snapshot), snapshot);
      const names = await projectNames(call.services);
      return result(renderSnapshot(snapshot, names), snapshot);
    },
  }),

  defineTool({
    name: "set_status",
    title: "Publish status board",
    description:
      "Publish the status board that humans and agents read with get_status. Replace the whole text: current work, " +
      "blockers, what you wait for. Markdown, at most 100 000 characters.",
    access: "orchestrator",
    input: z.strictObject({ text: boardTextSchema.min(1) }),
    annotations: { idempotentHint: true },
    async run(args, call) {
      const board = await call.services.board.set(args.text, call.actor);
      return result("Status published.", board);
    },
  }),

  defineTool({
    name: "nodes_list",
    title: "Cluster nodes",
    description: "List the cluster's nodes with role, health (online/stale/draining), capacity and which one leads.",
    access: "read",
    input: z.strictObject({}),
    annotations: { readOnlyHint: true },
    async run(_args, call) {
      const view = await clusterView(call.ctx);
      const now = call.ctx.clock.now();
      const lines = view.nodes.map(
        (node) =>
          `- ${node.name} (${node.id}, ${node.role}${node.leader ? ", leader" : ""}): ${node.health}, ` +
          `capacity ${node.capacity ?? "default"}, v${node.version}, seen ${ago(node.lastSeenAt, now)}`,
      );
      return result(lines.join("\n") || "No nodes registered.", view);
    },
  }),

  defineTool({
    name: "usage_summary",
    title: "Token usage",
    description:
      "Token usage and cost grouped by provider, account, model, job, day, node or role (orchestrator vs swarm) since " +
      "a point in time (a duration like 24h or 7d, an ISO date, or ms since epoch).",
    access: "read",
    input: z.strictObject({
      by: z.enum(USAGE_GROUPS).default("provider"),
      since: z.string().max(40).default("24h"),
    }),
    annotations: { readOnlyHint: true },
    async run(args, call) {
      const since = parseSince(args.since, call.ctx.clock.now());
      if (since === undefined || Number.isNaN(since)) {
        throw invalid("since must be a duration like 24h, an ISO date or ms");
      }
      const rows = await call.services.usage.summary({ by: args.by, since });
      const lines = rows.map((row) => `- ${row.key ?? "(none)"}: ${usageLine(row)} (${row.records} records)`);
      return result(
        [`Usage by ${args.by} since ${isoTime(since)}:`, ...(lines.length ? lines : ["(no usage recorded)"])].join(
          "\n",
        ),
        { by: args.by, since, rows },
      );
    },
  }),
];
