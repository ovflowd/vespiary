import { invalid } from "../../core/errors.js";
import { JOB_STATES } from "../../services/job-model.js";
import { bind, choice, clientOptions, collect, enc, examples, intArg, list } from "../context.js";
import { readValueArg } from "../input.js";
import { formatBytes, formatTime } from "../io.js";
import { parseProviderSpec } from "../values.js";

/** @import { Command } from 'commander' */
/** @import { Io } from '../io.js' */
/** @import { CommandContext } from '../context.js' */
/** @import { Client } from '../client.js' */

const MOVES = /** @type {const} */ (["up", "down", "top", "bottom"]);
const JOB_ID = "job id (j_...)";
const REQUEST_ID = "request id (r_...)";
const APPROVAL_STATES = /** @type {const} */ (["pending", "approved", "denied", "expired", "cancelled"]);

/**
 * @param {Client} client
 * @returns {Promise<Map<string, string>>} project id → name
 */
async function projectNames(client) {
  const body = await client.get("/projects");
  return new Map(body.projects.map((/** @type {any} */ project) => [project.id, project.name]));
}

/**
 * @param {CommandContext} ctx
 * @param {any[]} jobs
 * @param {Map<string, string>} names
 * @param {{ position?: boolean }} [options]
 */
function jobTable(ctx, jobs, names, options = {}) {
  ctx.out.table(
    jobs,
    [
      ...(options.position ? [{ key: "position", label: "#", align: /** @type {const} */ ("right") }] : []),
      { key: "id" },
      { key: "state", get: (job) => ctx.out.style(stateColor(job.state), job.state) },
      { key: "priority", label: "prio", align: "right" },
      { key: "project", get: (job) => names.get(job.projectId) ?? job.projectId },
      { key: "provider", get: (job) => (job.model ? `${job.provider}:${job.model}` : job.provider) },
      { key: "attempts", label: "try", get: (job) => `${job.attempts}/${job.maxAttempts}` },
      { key: "updated", get: (job) => formatTime(job.updatedAt) },
      { key: "title", max: 60 },
    ],
    { empty: "no jobs" },
  );
}

/**
 * @param {string} state
 * @returns {import('../io.js').StyleFormat}
 */
function stateColor(state) {
  if (state === "succeeded") return "green";
  if (state === "failed" || state === "cancelled") return "red";
  if (state === "running" || state === "leased") return "cyan";
  if (state === "parked") return "yellow";
  return "reset";
}

/**
 * A queued job with its 1-based place in scheduling order, which only the queue listing computes.
 * @param {Client} client
 * @param {any} job
 */
async function withPosition(client, job) {
  if (job.state !== "queued") return job;
  const body = await client.get("/queue", { state: "queued" });
  const listed = body.jobs.find((/** @type {any} */ candidate) => candidate.id === job.id);
  return { ...job, position: listed?.position ?? null };
}

/**
 * @param {CommandContext} ctx
 * @param {any} job
 * @param {Map<string, string>} names
 */
function printJob(ctx, job, names) {
  ctx.out.pairs([
    ["id", job.id],
    ["title", job.title],
    ["state", job.state],
    ["project", names.get(job.projectId) ?? job.projectId],
    ["kind", job.kind],
    ["provider", job.model ? `${job.provider}:${job.model}` : job.provider],
    ["mode", job.mode],
    ["priority", job.priority],
    ...(job.state === "queued" ? [/** @type {[string, unknown]} */ (["position", job.position])] : []),
    ["attempts", `${job.attempts}/${job.maxAttempts}`],
    ["branch", job.branch],
    ["base", job.baseRef],
    ["labels", job.labels],
    ["node", job.leaseNode],
    ["created", `${formatTime(job.createdAt)} by ${job.createdBy}`],
    ["started", formatTime(job.startedAt)],
    ["finished", formatTime(job.finishedAt)],
    ["exit code", job.exitCode],
    ["error", job.error],
    ["summary", job.resultSummary],
  ]);
}

/**
 * @param {Io} io
 * @param {Command} program
 */
export function registerQueueCommands(io, program) {
  const queue = program.command("queue").description("the swarm's job queue");

  bind(
    io,
    clientOptions(
      queue
        .command("ls")
        .alias("list")
        .option(
          "--state <state>",
          "only this state (default: queued, leased, running and parked)",
          choice(JOB_STATES, "state"),
        )
        .option("--project <name>", "only this project")
        .description("list waiting, running and parked jobs in scheduling order"),
    ),
    async (ctx) => {
      const client = await ctx.client();
      const body = await client.get("/queue", { state: ctx.opts.state, project: ctx.opts.project });
      const names = await projectNames(client);
      ctx.out.result(body, (data) => jobTable(ctx, data.jobs, names, { position: true }));
    },
  );

  bind(
    io,
    clientOptions(
      examples(
        queue
          .command("add")
          .argument("[prompt]", "the task; - reads stdin, @file reads a file")
          .requiredOption("-p, --project <name>", "project name")
          .option("-t, --title <title>", "short title (default: first line of the prompt)")
          .option("--priority <n>", "higher runs first (-1000..1000)", intArg({ min: -1000, max: 1000 }))
          .option("--provider <provider[:model]>", "agent for this job (default: swarm.provider)", parseProviderSpec)
          .option("--mode <mode>", "rw (worktree on a branch) or ro (read-only)", choice(["rw", "ro"], "mode"))
          .option("--label <label>", "node label the job needs (repeatable)", collect)
          .option("--base-ref <ref>", "branch, tag or commit to start from")
          .option("--branch <name>", "branch to create (default: vespiary/<job-id>)")
          .option("--node <id>", "run only on this node")
          .option("--max-attempts <n>", "retries before parking", intArg({ min: 1, max: 20 }))
          .option("--review-of <job-id>", "make this a review job of another job")
          .description("enqueue a job"),
        [
          'vespiary queue add -p web "Fix the flaky login test"',
          "vespiary queue add -p web --mode ro --title 'Audit deps' @task.md",
          "git diff | vespiary queue add -p web -",
        ],
      ),
    ),
    async (ctx, promptArg) => {
      const prompt = await readValueArg(ctx.io, promptArg ?? "-");
      if (!prompt.trim()) throw invalid("the prompt is empty");
      const title = ctx.opts.title ?? (prompt.trim().split("\n")[0] ?? "").slice(0, 120);
      const spec = ctx.opts.provider;
      const client = await ctx.client();
      const job = await client.post("/queue", {
        project: ctx.opts.project,
        title,
        prompt,
        ...(ctx.opts.reviewOf ? { kind: "review", parentId: ctx.opts.reviewOf } : {}),
        ...(spec ? { provider: spec.provider, ...(spec.model ? { model: spec.model } : {}) } : {}),
        ...(ctx.opts.priority === undefined ? {} : { priority: ctx.opts.priority }),
        ...(ctx.opts.mode ? { mode: ctx.opts.mode } : {}),
        ...(ctx.opts.label ? { labels: ctx.opts.label } : {}),
        ...(ctx.opts.baseRef ? { baseRef: ctx.opts.baseRef } : {}),
        ...(ctx.opts.branch ? { branch: ctx.opts.branch } : {}),
        ...(ctx.opts.node ? { nodeAffinity: ctx.opts.node } : {}),
        ...(ctx.opts.maxAttempts ? { maxAttempts: ctx.opts.maxAttempts } : {}),
      });
      ctx.out.result(job, () => ctx.out.success(`queued ${job.id}: ${job.title}`));
    },
  );

  bind(
    io,
    clientOptions(queue.command("show").argument("<id>", JOB_ID).description("show one job")),
    async (ctx, id) => {
      const client = await ctx.client();
      const found = await client.get(`/jobs/${enc(id)}`);
      const job = await withPosition(client, found);
      const names = await projectNames(client);
      ctx.out.result(job, (data) => printJob(ctx, data, names));
    },
  );

  for (const [name, aliases, description] of /** @type {const} */ ([
    ["cancel", ["rm"], "cancel a job (queued, or kill a running one)"],
    ["park", [], "hold a queued job (skipped by the scheduler) or park a failed one"],
    ["resume", [], "put a parked or cancelled job back in the queue, keeping its place"],
    ["retry", [], "run a failed, parked or cancelled job again (goes to the end of the queue)"],
  ])) {
    const command = queue.command(name).argument("<id>", JOB_ID).description(description);
    for (const alias of aliases) command.alias(alias);
    if (name === "cancel") command.option("--reason <text>", "why (shown in the job and the audit log)");
    bind(io, clientOptions(command), async (ctx, id) => {
      const client = await ctx.client();
      const body = name === "cancel" && ctx.opts.reason ? { reason: ctx.opts.reason } : {};
      const job = await client.post(`/jobs/${enc(id)}/${name}`, body);
      ctx.out.result(job, () => ctx.out.success(`${job.id} ${job.state}`));
    });
  }

  bind(
    io,
    clientOptions(
      queue
        .command("move")
        .argument("<id>", JOB_ID)
        .argument("<where>", MOVES.join("|"), choice(MOVES, "where"))
        .description("reorder a queued job"),
    ),
    async (ctx, id, where) => {
      const client = await ctx.client();
      const before = await client.get(`/jobs/${enc(id)}`);
      const moved = await client.post(`/jobs/${enc(id)}/move`, { to: where });
      const job = await withPosition(client, moved);
      // Moving past a job of another priority takes that job's priority, which would otherwise go unnoticed.
      const priority =
        job.priority === before.priority ? "" : ` (priority now ${job.priority}, was ${before.priority})`;
      ctx.out.result(job, () => ctx.out.success(`${job.id} moved ${where}: #${job.position ?? "-"}${priority}`));
    },
  );

  bind(
    io,
    clientOptions(
      queue
        .command("prio")
        .alias("priority")
        .argument("<id>", JOB_ID)
        .argument("<priority>", "-1000..1000, higher runs first", intArg({ min: -1000, max: 1000 }))
        .description("change a job's priority"),
    ),
    async (ctx, id, priority) => {
      const client = await ctx.client();
      const changed = await client.post(`/jobs/${enc(id)}/priority`, { priority });
      const job = await withPosition(client, changed);
      const place = job.position ? `, now #${job.position}` : "";
      ctx.out.result(job, () => ctx.out.success(`${job.id} priority ${job.priority}${place}`));
    },
  );

  bind(
    io,
    clientOptions(
      queue
        .command("clear")
        .option("--project <name>", "only this project")
        .option("--state <state>", "queued (default) or parked", choice(["queued", "parked"], "state"))
        .description("cancel every queued (or parked) job"),
      { yes: true },
    ),
    async (ctx) => {
      const state = ctx.opts.state ?? "queued";
      const filter = { state, ...(ctx.opts.project ? { project: ctx.opts.project } : {}) };
      const client = await ctx.client();
      const matching = await client.get("/queue", filter);
      const scope = ctx.opts.project ? ` of ${ctx.opts.project}` : "";
      if (matching.jobs.length === 0) {
        ctx.out.result({ cancelled: 0, ids: [] }, () => ctx.out.info(`no ${state} jobs${scope}: nothing to clear`));
        return;
      }
      await ctx.confirm(`Cancel ${matching.jobs.length} ${state} job(s)${scope}?`);
      const result = await client.post("/queue/clear", filter);
      ctx.out.result(result, (data) => ctx.out.success(`cancelled ${data.cancelled} job(s)`));
    },
  );
}

/**
 * Follows an SSE `chunk`/`end` stream of a job file to stdout until the job finishes or Ctrl-C.
 * @param {CommandContext} ctx
 * @param {Client} client
 * @param {string} path
 * @param {number} tail
 */
async function followFile(ctx, client, path, tail) {
  const controller = new AbortController();
  const onSignal = () => controller.abort();
  process.once("SIGINT", onSignal);
  try {
    for await (const event of client.stream(path, { query: { tail, follow: true }, signal: controller.signal })) {
      if (event.event === "chunk") ctx.io.stdout.write(JSON.parse(event.data).text);
      else if (event.event === "end") break;
    }
  } finally {
    process.off("SIGINT", onSignal);
  }
}

/**
 * @param {Io} io
 * @param {Command} program
 */
export function registerJobCommands(io, program) {
  const jobs = program.command("jobs").description("jobs in every state: history, logs, results, usage");

  bind(
    io,
    clientOptions(
      jobs
        .command("ls")
        .alias("list")
        .option("--state <states>", "comma-separated states", list)
        .option("--project <name>", "only this project")
        .option("--limit <n>", "how many (default 50)", intArg({ min: 1, max: 1000 }))
        .option("--before <id>", "page: jobs older than this id")
        .description("list jobs, newest first"),
    ),
    async (ctx) => {
      for (const state of ctx.opts.state ?? []) choice(JOB_STATES, "state")(state);
      const client = await ctx.client();
      const body = await client.get("/jobs", {
        state: ctx.opts.state,
        project: ctx.opts.project,
        limit: ctx.opts.limit ?? 50,
        before: ctx.opts.before,
      });
      const names = await projectNames(client);
      ctx.out.result(body, (data) => jobTable(ctx, data.jobs, names));
    },
  );

  bind(
    io,
    clientOptions(jobs.command("show").argument("<id>", JOB_ID).description("show one job")),
    async (ctx, id) => {
      const client = await ctx.client();
      const found = await client.get(`/jobs/${enc(id)}`);
      const job = await withPosition(client, found);
      const names = await projectNames(client);
      ctx.out.result(job, (data) => printJob(ctx, data, names));
    },
  );

  bind(
    io,
    clientOptions(
      jobs
        .command("logs")
        .argument("<id>", JOB_ID)
        .option("-f, --follow", "keep streaming until the job finishes")
        .option("--stderr", "the agent's stderr log instead of its JSON output stream")
        .option("-n, --tail <lines>", "lines to show (default 200)", intArg({ min: 0, max: 100_000 }))
        .description("print a job's output"),
    ),
    async (ctx, id) => {
      const client = await ctx.client();
      const kind = ctx.opts.stderr ? "log" : "output";
      const tail = ctx.opts.tail ?? 200;
      if (ctx.opts.follow) {
        await followFile(ctx, client, `/jobs/${enc(id)}/${kind}`, tail);
        return;
      }
      const text = await client.get(`/jobs/${enc(id)}/${kind}`, { tail });
      if (ctx.opts.json) ctx.out.result({ id, kind, text });
      else ctx.io.stdout.write(String(text));
    },
  );

  bind(
    io,
    clientOptions(jobs.command("result").argument("<id>", JOB_ID).description("print a job's result")),
    async (ctx, id) => {
      const client = await ctx.client();
      const text = await client.get(`/jobs/${enc(id)}/result`);
      if (ctx.opts.json) ctx.out.result({ id, result: text });
      else ctx.io.stdout.write(String(text).endsWith("\n") ? String(text) : `${text}\n`);
    },
  );

  bind(
    io,
    clientOptions(
      jobs
        .command("samples")
        .argument("<id>", JOB_ID)
        .option("--limit <n>", "most recent samples", intArg({ min: 1, max: 10_000 }))
        .description("CPU, memory and worktree size of a job over time"),
    ),
    async (ctx, id) => {
      const client = await ctx.client();
      const body = await client.get(`/jobs/${enc(id)}/samples`, { limit: ctx.opts.limit });
      ctx.out.result(body, (data) => ctx.out.table(data.samples, sampleColumns(), { empty: "no samples yet" }));
    },
  );

  bind(
    io,
    clientOptions(jobs.command("usage").argument("<id>", JOB_ID).description("tokens and cost of a job")),
    async (ctx, id) => {
      const client = await ctx.client();
      const body = await client.get(`/jobs/${enc(id)}/usage`);
      ctx.out.result(body, (data) => {
        ctx.out.pairs(Object.entries(data.totals ?? {}));
        ctx.out.line();
        ctx.out.table(data.byModel ?? [], usageColumns());
      });
    },
  );
}

/** @returns {import('../io.js').Column[]} */
export function sampleColumns() {
  return [
    { key: "at", get: (row) => formatTime(row.at) },
    { key: "cpuPct", label: "cpu", get: (row) => `${Number(row.cpuPct ?? 0).toFixed(1)}%`, align: "right" },
    { key: "rssBytes", label: "memory", get: (row) => formatBytes(row.rssBytes), align: "right" },
    { key: "diskBytes", label: "disk", get: (row) => formatBytes(row.diskBytes), align: "right" },
  ];
}

/** @returns {import('../io.js').Column[]} */
export function usageColumns() {
  return [
    { key: "key", label: "group" },
    { key: "inputTokens", label: "input", align: "right" },
    { key: "outputTokens", label: "output", align: "right" },
    { key: "cacheReadTokens", label: "cache read", align: "right" },
    { key: "cacheWriteTokens", label: "cache write", align: "right" },
    { key: "reasoningTokens", label: "reasoning", align: "right" },
    {
      key: "costUsd",
      label: "cost $",
      align: "right",
      get: (row) => (row.costUsd === null || row.costUsd === undefined ? "-" : Number(row.costUsd).toFixed(4)),
    },
  ];
}

/**
 * @param {Io} io
 * @param {Command} program
 */
export function registerRequestCommands(io, program) {
  const requests = program.command("requests").description("requests from humans and agents to the orchestrator");

  bind(
    io,
    clientOptions(
      requests
        .command("ls")
        .alias("list")
        .option("--status <status>", "open (default), closed or all", choice(["open", "closed", "all"], "status"))
        .option("--limit <n>", "how many", intArg({ min: 1, max: 1000 }))
        .description("list requests"),
    ),
    async (ctx) => {
      const client = await ctx.client();
      const status = ctx.opts.status ?? "open";
      const body = await client.get("/requests", {
        status: status === "all" ? undefined : status,
        limit: ctx.opts.limit,
      });
      ctx.out.result(body, (data) =>
        ctx.out.table(
          data.requests,
          [
            { key: "id" },
            { key: "status" },
            { key: "priority", label: "prio", align: "right" },
            { key: "from", get: (row) => row.fromLabel },
            { key: "source" },
            { key: "created", get: (row) => formatTime(row.createdAt) },
            { key: "title", get: (row) => row.title ?? row.text, max: 70 },
          ],
          { empty: "no requests" },
        ),
      );
    },
  );

  bind(
    io,
    clientOptions(requests.command("show").argument("<id>", REQUEST_ID).description("show a request and its replies")),
    async (ctx, id) => {
      const client = await ctx.client();
      const request = await client.get(`/requests/${enc(id)}`);
      ctx.out.result(request, (data) => {
        ctx.out.pairs([
          ["id", data.id],
          ["status", data.status],
          ["from", `${data.fromLabel} via ${data.source}`],
          ["created", formatTime(data.createdAt)],
          ["title", data.title],
        ]);
        ctx.out.line();
        ctx.out.line(data.text);
        for (const reply of data.replies ?? []) {
          ctx.out.line();
          ctx.out.line(ctx.out.style("dim", `— ${reply.by}, ${formatTime(reply.at)}`));
          ctx.out.line(reply.text);
        }
      });
    },
  );

  bind(
    io,
    clientOptions(
      requests
        .command("reply")
        .argument("<id>", REQUEST_ID)
        .argument("<text>", "reply text; - reads stdin, @file reads a file")
        .option("--close", "close the request with this reply")
        .description("reply to a request (delivered back to the chat it came from)"),
    ),
    async (ctx, id, textArg) => {
      const text = await readValueArg(ctx.io, textArg);
      const client = await ctx.client();
      const reply = await client.post(`/requests/${enc(id)}/reply`, { text, close: Boolean(ctx.opts.close) });
      ctx.out.result(reply, () => ctx.out.success(`replied to ${id}${ctx.opts.close ? " and closed it" : ""}`));
    },
  );

  bind(
    io,
    clientOptions(requests.command("close").argument("<id>", REQUEST_ID).description("close a request")),
    async (ctx, id) => {
      const client = await ctx.client();
      const request = await client.post(`/requests/${enc(id)}/close`);
      ctx.out.result(request, () => ctx.out.success(`closed ${id}`));
    },
  );

  bind(
    io,
    clientOptions(
      requests
        .command("add")
        .argument("<text>", "the request; - reads stdin, @file reads a file")
        .option("-t, --title <title>", "short title")
        .option("--priority <n>", "higher is more urgent", intArg({ min: -1000, max: 1000 }))
        .description("post a request to the orchestrator"),
    ),
    async (ctx, textArg) => {
      const text = await readValueArg(ctx.io, textArg);
      const client = await ctx.client();
      const request = await client.post("/requests", {
        text,
        ...(ctx.opts.title ? { title: ctx.opts.title } : {}),
        ...(ctx.opts.priority === undefined ? {} : { priority: ctx.opts.priority }),
      });
      ctx.out.result(request, () => ctx.out.success(`posted ${request.id}`));
    },
  );
}

/**
 * @param {Io} io
 * @param {Command} program
 */
export function registerApprovalCommands(io, program) {
  const approvals = program.command("approvals").description("approvals agents asked humans for");

  bind(
    io,
    clientOptions(
      approvals
        .command("ls")
        .alias("list")
        .option(
          "--state <state>",
          "pending (default) or approved, denied, expired, cancelled",
          choice(APPROVAL_STATES, "state"),
        )
        .option("--all", "every state")
        .option("--limit <n>", "how many", intArg({ min: 1, max: 1000 }))
        .description("list approvals"),
    ),
    async (ctx) => {
      const client = await ctx.client();
      const body = await client.get("/approvals", {
        state: ctx.opts.all ? undefined : (ctx.opts.state ?? "pending"),
        limit: ctx.opts.limit,
      });
      ctx.out.result(body, (data) =>
        ctx.out.table(
          data.approvals,
          [
            { key: "ref" },
            { key: "state" },
            { key: "kind" },
            { key: "by", get: (row) => row.requestedBy },
            { key: "job", get: (row) => row.jobId },
            { key: "expires", get: (row) => (row.state === "pending" ? formatTime(row.expiresAt) : "-") },
            { key: "summary", max: 70 },
          ],
          { empty: "no approvals" },
        ),
      );
    },
  );

  bind(
    io,
    clientOptions(
      approvals.command("show").argument("<ref>", "approval ref, e.g. K7Q2").description("show one approval"),
    ),
    async (ctx, ref) => {
      const client = await ctx.client();
      const approval = await client.get(`/approvals/${enc(ref)}`);
      ctx.out.result(approval);
    },
  );

  for (const [name, past] of /** @type {const} */ ([
    ["approve", "approved"],
    ["deny", "denied"],
    ["cancel", "cancelled"],
  ])) {
    bind(
      io,
      clientOptions(
        approvals.command(name).argument("<ref>", "approval ref, e.g. K7Q2").description(`${name} a pending approval`),
      ),
      async (ctx, ref) => {
        const client = await ctx.client();
        const approval = await client.post(`/approvals/${enc(ref)}/${name}`);
        ctx.out.result(approval, () => ctx.out.success(`${approval.ref} ${past}: ${approval.summary}`));
      },
    );
  }
}

/**
 * @param {Io} io
 * @param {Command} program
 */
export function registerBoardCommands(io, program) {
  const board = program.command("board").description("the orchestrator's published status board");

  bind(io, clientOptions(board.command("show", { isDefault: true }).description("print the board")), async (ctx) => {
    const client = await ctx.client();
    const body = await client.get("/board");
    ctx.out.result(body, (data) => {
      ctx.out.line(ctx.out.style("dim", `updated ${formatTime(data.updatedAt)} by ${data.updatedBy ?? "-"}`));
      ctx.out.line(data.text || "(empty)");
    });
  });

  bind(
    io,
    clientOptions(
      board.command("set").argument("<text>", "- reads stdin, @file reads a file").description("replace the board"),
    ),
    async (ctx, textArg) => {
      const text = await readValueArg(ctx.io, textArg);
      const client = await ctx.client();
      const body = await client.put("/board", { text });
      ctx.out.result(body, () => ctx.out.success("board updated"));
    },
  );
}

/**
 * One event as a log line, or as one JSON object per line with `--json`.
 * @param {CommandContext} ctx
 * @param {any} event
 */
function printEvent(ctx, event) {
  if (ctx.opts.json) {
    ctx.io.stdout.write(`${JSON.stringify(event)}\n`);
    return;
  }
  const subject = event.subject ? ` ${event.subject.kind}:${event.subject.id}` : "";
  ctx.out.line(
    `${new Date(event.at).toISOString()} ${ctx.out.style("bold", event.type)}${subject} ${JSON.stringify(event.data ?? {})}`,
  );
}

/**
 * @param {Io} io
 * @param {Command} program
 */
export function registerEventCommands(io, program) {
  bind(
    io,
    clientOptions(
      program
        .command("events")
        .option("--since <id>", "replay events after this id first (0 = everything kept)", intArg({ min: 0 }))
        .option("--type <types>", "event types or prefixes like job. (comma-separated, repeatable)", list)
        .option("--limit <n>", "stop after this many events (--recent: how many, default 20)", intArg({ min: 1 }))
        .option("--recent", "print the newest events and exit instead of streaming")
        .description("stream live events (Ctrl-C to stop); --json prints one JSON object per line"),
    ),
    async (ctx) => {
      const client = await ctx.client();
      if (ctx.opts.recent) {
        const body = await client.get("/events/recent", {
          limit: ctx.opts.limit ?? 20,
          types: ctx.opts.type?.join(","),
        });
        for (const event of body.events.toReversed()) printEvent(ctx, event);
        return;
      }
      const controller = new AbortController();
      const onSignal = () => controller.abort();
      process.once("SIGINT", onSignal);
      try {
        const stream = client.stream("/events", {
          query: { since: ctx.opts.since, types: ctx.opts.type?.join(",") },
          signal: controller.signal,
        });
        let seen = 0;
        for await (const event of stream) {
          printEvent(ctx, JSON.parse(event.data));
          seen += 1;
          if (ctx.opts.limit && seen >= ctx.opts.limit) {
            controller.abort();
            break;
          }
        }
      } finally {
        process.off("SIGINT", onSignal);
      }
    },
  );
}
