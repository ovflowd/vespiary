import { once } from "node:events";
import { resolve } from "node:path";

import { invalid } from "../../core/errors.js";
import { TOKEN_ROLES } from "../../services/tokens.js";
import { bind, choice, clientOptions, enc, intArg } from "../context.js";
import { formatBytes, formatTime } from "../io.js";

/** @import { Command } from 'commander' */
/** @import { Io } from '../io.js' */
/** @import { CommandContext } from '../context.js' */

/** @param {number | null | undefined} value */
const pct = (value) => (typeof value === "number" ? `${value.toFixed(1)}%` : "-");

/**
 * @param {CommandContext} ctx
 * @param {any} provider
 */
function providerVerdicts(ctx, provider) {
  for (const [role, problem] of Object.entries(provider.roles ?? {})) {
    if (problem) ctx.out.line(`  ${ctx.out.style("dim", `${provider.id} ${role}:`)} ${problem}`);
  }
}

/** @param {any} detected */
function installedText(detected) {
  if (!detected?.installed) return "no";
  return detected.version ? `${detected.version}${detected.via ? ` (${detected.via})` : ""}` : "yes";
}

/** @param {boolean | undefined | null} value */
const authText = (value) => (value === true ? "yes" : value === false ? "no" : "?");

/**
 * `vespiary providers`: which agent CLIs this node has, their login state and the roles each can fill.
 * @param {Io} io
 * @param {Command} program
 */
export function registerProviderCommands(io, program) {
  const providers = program.command("providers").description("agent CLIs on this node and what each can do");

  bind(
    io,
    clientOptions(
      providers
        .command("ls", { isDefault: true })
        .alias("list")
        .option("--refresh", "detect again instead of using the cached result")
        .description("list providers: installed, logged in, roles"),
    ),
    async (ctx) => {
      const client = await ctx.client();
      const body = await client.get("/providers", { refresh: ctx.opts.refresh });
      ctx.out.result(body, (data) => {
        ctx.out.table(data.providers, [
          { key: "id" },
          { key: "enabled", get: (row) => (row.enabled ? "yes" : "no") },
          { key: "installed", get: (row) => installedText(row.detected) },
          { key: "auth", label: "logged in", get: (row) => authText(row.detected?.authenticated) },
          { key: "orchestrator", get: (row) => (row.roles.orchestrator ? "no" : "yes") },
          { key: "swarm", get: (row) => (row.roles.swarm ? "no" : "yes") },
          { key: "research", get: (row) => (row.roles.research ? "no" : "yes") },
        ]);
        for (const provider of data.providers) providerVerdicts(ctx, provider);
      });
    },
  );

  bind(
    io,
    clientOptions(
      providers
        .command("show")
        .argument("<id>", "provider id")
        .option("--refresh", "detect again instead of using the cached result")
        .description("one provider in detail"),
    ),
    async (ctx, id) => {
      const client = await ctx.client();
      const provider = await client.get(`/providers/${enc(id)}`, { refresh: ctx.opts.refresh });
      ctx.out.result(provider, (data) => {
        ctx.out.pairs([
          ["provider", `${data.label} (${data.id})`],
          ["enabled", data.enabled ? "yes" : "no"],
          ["installed", installedText(data.detected)],
          ["logged in", authText(data.detected?.authenticated)],
          ["detail", data.detected?.detail ?? ""],
          [
            "capabilities",
            Object.entries(data.capabilities)
              .filter(([, on]) => on)
              .map(([name]) => name)
              .join(", "),
          ],
          ["credentials", data.credentialEnv.join(", ") || "-"],
        ]);
        providerVerdicts(ctx, data);
      });
    },
  );
}

/**
 * `vespiary executor` and `vespiary metrics`: what this node runs right now and how loaded it is.
 * @param {Io} io
 * @param {Command} program
 */
export function registerNodeRuntimeCommands(io, program) {
  bind(
    io,
    clientOptions(program.command("executor").description("this node's swarm executor: capacity and running jobs")),
    async (ctx) => {
      const client = await ctx.client();
      const status = await client.get("/executor");
      ctx.out.result(status, (data) => {
        ctx.out.pairs([
          ["node", data.nodeId],
          ["executor", data.running ? "running" : "stopped"],
          ["capacity", data.capacity ?? "-"],
          ["launcher", data.launcher ?? "-"],
        ]);
        ctx.out.line();
        ctx.out.table(
          data.jobs ?? [],
          [
            { key: "id" },
            { key: "provider" },
            { key: "phase" },
            { key: "pid", align: "right" },
            { key: "agentPid", label: "agent pid", align: "right" },
            { key: "stopping", get: (row) => (row.stopping ? "yes" : "") },
            { key: "worktree" },
          ],
          { empty: "no jobs running on this node" },
        );
      });
    },
  );

  bind(
    io,
    clientOptions(
      program
        .command("metrics")
        .option("--prometheus", "print the Prometheus exposition (GET /metrics) verbatim")
        .description("host load, running jobs' CPU/memory/disk and token usage"),
    ),
    async (ctx) => {
      const client = await ctx.client();
      if (ctx.opts.prometheus) {
        const response = await client.send("GET", "/metrics", { headers: { accept: "text/plain" } });
        const text = await response.text();
        if (!response.ok) throw invalid(`GET /metrics: ${response.status} ${text.slice(0, 200)}`);
        ctx.io.stdout.write(text);
        return;
      }
      const overview = await client.get("/metrics/overview");
      ctx.out.result(overview, (data) => {
        const host = data.host;
        ctx.out.pairs([
          ["node", data.nodeId],
          ["cpu", host ? `${pct(host.cpu.pct)} of ${host.cpu.cores} cores, load ${host.load.join(" ")}` : "-"],
          ["memory", host ? `${formatBytes(host.memory.used)} of ${formatBytes(host.memory.total)} used` : "-"],
          ["temperature", host?.temperature?.main === null || !host ? "-" : `${host.temperature.main} °C`],
          ["disks", host?.disks?.map((/** @type {any} */ disk) => `${disk.mount} ${pct(disk.pct)}`).join(", ") || "-"],
          ["approvals", `${data.approvalsPending} pending`],
          ["requests", `${data.requestsOpen} open`],
        ]);
        ctx.out.line();
        ctx.out.table(
          data.processes?.jobs ?? [],
          [
            { key: "id", label: "job" },
            { key: "cpu", get: (row) => pct(row.cpuPct), align: "right" },
            { key: "rss", label: "memory", get: (row) => formatBytes(row.rssBytes), align: "right" },
            { key: "disk", label: "worktree", get: (row) => formatBytes(row.diskBytes), align: "right" },
            { key: "processes", align: "right" },
          ],
          { empty: "no jobs running on this node" },
        );
        ctx.out.line();
        /** @type {any[]} */
        const rows = [];
        for (const [period, list] of Object.entries(data.usage ?? {})) {
          for (const row of /** @type {any[]} */ (list)) rows.push({ period, ...row });
        }
        ctx.out.table(
          rows,
          [
            { key: "period" },
            { key: "key", label: "provider" },
            { key: "inputTokens", label: "input", align: "right" },
            { key: "outputTokens", label: "output", align: "right" },
            { key: "costUsd", label: "cost", get: (row) => `$${Number(row.costUsd ?? 0).toFixed(2)}`, align: "right" },
          ],
          { empty: "no token usage in the last 30 days" },
        );
      });
    },
  );
}

/**
 * `vespiary security`: the command gate's rules, a dry run of a command, and the gate's decisions.
 * @param {Io} io
 * @param {Command} program
 */
export function registerSecurityCommands(io, program) {
  const security = program
    .command("security")
    .enablePositionalOptions()
    .description("the command gate agents' tool calls go through");

  bind(io, clientOptions(security.command("rules").description("the gate's configuration and rules")), async (ctx) => {
    const client = await ctx.client();
    const body = await client.get("/security/gate");
    ctx.out.result(body);
  });

  bind(
    io,
    clientOptions(
      security
        .command("check")
        .argument("[command...]", "a shell command, as an agent would run it")
        .option("--tool <name>", "a file tool instead (Read, Edit, Write, ...)")
        .option("--path <path>", "the file the tool would touch")
        .passThroughOptions()
        .description("what the gate would decide for a command or a file access (options go before the command)"),
    ),
    async (ctx, words) => {
      const command = /** @type {string[]} */ (words).join(" ").trim();
      if (!command && !(ctx.opts.tool && ctx.opts.path)) throw invalid("give a command, or --tool and --path");
      const client = await ctx.client();
      const verdict = await client.post(
        "/security/gate/check",
        command ? { command } : { tool: ctx.opts.tool, path: ctx.opts.path },
      );
      ctx.out.result(verdict, (data) => {
        const decision = data.decision ?? "allow";
        const color = decision === "deny" ? "red" : decision === "ask" ? "yellow" : "green";
        ctx.out.line(`${ctx.out.style(color, decision)}${data.why ? `  ${data.why}` : ""}`);
      });
    },
  );

  bind(
    io,
    clientOptions(
      security
        .command("log")
        .option("-n, --tail <n>", "how many recent decisions", intArg({ min: 1, max: 5000 }))
        .description("recent gate decisions (asks and denials)"),
    ),
    async (ctx) => {
      const client = await ctx.client();
      const body = await client.get("/security/gate/audit", { tail: ctx.opts.tail ?? 50 });
      ctx.out.result(body, (data) =>
        ctx.out.table(
          data.entries,
          [
            { key: "t", label: "at", get: (row) => (row.t ? formatTime(Date.parse(row.t)) : "") },
            { key: "scope" },
            { key: "decision" },
            { key: "ref", get: (row) => (row.ref ? `${row.ref} ${row.approval ?? ""}`.trim() : "") },
            { key: "why", max: 60 },
            { key: "cmd", label: "call", max: 80 },
          ],
          { empty: "no gate decisions yet" },
        ),
      );
    },
  );
}

/**
 * `vespiary signer`: commit-signing custody. `serve` and the `sign` shim are internal; `status` and `setup` are for
 * the admin.
 * @param {Io} io
 * @param {Command} program
 */
export function registerSignerCommands(io, program) {
  const signer = program.command("signer").description("optional commit signer that keeps the key from the agents");

  bind(
    io,
    clientOptions(signer.command("status").description("whether the daemon reaches the signer")),
    async (ctx) => {
      const client = await ctx.client();
      const status = await client.get("/security/signer");
      ctx.out.result(status, (data) =>
        ctx.out.pairs([
          ["signing", data.enabled ? "enabled" : "disabled (executor.signing.enabled)"],
          ["socket", data.socket],
          ["reachable", data.reachable ? "yes" : "no"],
          ["detail", data.detail],
        ]),
      );
    },
  );

  bind(
    io,
    signer
      .command("setup")
      .option("--key-dir <dir>", "where the signer keeps its key (owned by the signer's user)")
      .option("--email <email>", "committer email, for an allowed_signers line")
      .option("--group <group>", "the daemon's group, for --print-unit")
      .option("--socket <path>", "the signer's socket")
      .option("--print-unit", "also print the systemd unit for the signer")
      .option("--json", "print JSON")
      .description("create the signing key (run as root) and print the settings and unit to use it"),
    async (ctx) => {
      const { allowedSignersLine, ensureSigningKey, renderSignerUnit, SIGNER_DEFAULTS } =
        await import("../../security/signer.js");
      const keyDir = ctx.opts.keyDir ? resolve(ctx.io.cwd, ctx.opts.keyDir) : SIGNER_DEFAULTS.keyDir;
      const socket = ctx.opts.socket ?? SIGNER_DEFAULTS.socket;
      if (ctx.opts.printUnit && !ctx.opts.group) throw invalid("--print-unit needs --group <the daemon's group>");
      let key;
      try {
        key = await ensureSigningKey({ keyDir });
      } catch (error) {
        const code = /** @type {NodeJS.ErrnoException} */ (error).code;
        if (code === "EACCES" || code === "EPERM") {
          throw invalid(`cannot write ${keyDir}: run this as root (sudo vespiary signer setup ...) or pick --key-dir`);
        }
        throw error;
      }
      const unit = ctx.opts.printUnit ? renderSignerUnit({ group: ctx.opts.group, keyDir, socket }) : null;
      const result = {
        keyFile: key.keyFile,
        created: key.created,
        publicKey: key.publicKey,
        allowedSigners: ctx.opts.email ? allowedSignersLine(ctx.opts.email, key.publicKey) : null,
        socket,
        unit,
      };
      ctx.out.result(result, (data) => {
        ctx.out.success(`${data.created ? "created" : "found"} ${data.keyFile}`);
        ctx.out.line(data.publicKey);
        if (data.allowedSigners) ctx.out.line(`allowed_signers: ${data.allowedSigners.trim()}`);
        ctx.out.line();
        ctx.out.line("Then, as the daemon's user:");
        ctx.out.line(`  vespiary config set executor.signing.publicKey '${data.publicKey}'`);
        if (socket !== SIGNER_DEFAULTS.socket) ctx.out.line(`  vespiary config set executor.signing.socket ${socket}`);
        ctx.out.line("  vespiary config set executor.signing.enabled on");
        if (data.unit) {
          ctx.out.line();
          ctx.io.stdout.write(data.unit);
        }
      });
    },
  );

  bind(
    io,
    signer
      .command("serve", { hidden: true })
      .option("--socket <path>", "unix socket to listen on")
      .option("--key <file>", "SSH signing key (readable only by the signer's user)")
      .option("--socket-mode <octal>", "socket permissions (default 660: the daemon's group may connect)", (value) => {
        if (!/^[0-7]{3}$/.test(value)) throw invalid("--socket-mode takes an octal mode such as 660");
        return Number.parseInt(value, 8);
      })
      .description("serve signing requests until SIGTERM"),
    async (ctx) => {
      const { serveSigner } = await import("../../security/signer.js");
      const handle = await serveSigner({
        socket: ctx.opts.socket,
        keyFile: ctx.opts.key,
        socketMode: ctx.opts.socketMode,
        env: ctx.io.env,
        stderr: ctx.io.stderr,
      });
      const stopped = Promise.race([once(process, "SIGTERM"), once(process, "SIGINT")]);
      await stopped;
      await handle.close();
    },
  );
}

/**
 * @param {CommandContext} ctx
 * @param {any} report
 */
function printJanitorReport(ctx, report) {
  if (!report) {
    ctx.out.info("no janitor pass has run on this node yet");
    return;
  }
  ctx.out.pairs([
    ["at", formatTime(report.at)],
    ["mode", report.apply ? "applied" : "dry run"],
    ["disk", `${report.level}, ${pct(report.disk.usedPct)} used, ${formatBytes(report.disk.freeBytes)} free`],
    ["reclaimable", formatBytes(report.reclaimableBytes)],
  ]);
  ctx.out.line();
  ctx.out.table(
    report.actions,
    [
      { key: "what" },
      { key: "path", max: 70 },
      { key: "bytes", get: (row) => formatBytes(row.bytes), align: "right" },
      { key: "done", get: (row) => (row.done ? "yes" : "") },
      { key: "note", max: 60 },
    ],
    { empty: "nothing to clean" },
  );
}

/**
 * `vespiary janitor`: disk cleanup report and runs (dry run unless --apply).
 * @param {Io} io
 * @param {Command} program
 */
export function registerJanitorCommands(io, program) {
  const janitor = program.command("janitor").description("disk cleanup of worktrees, job logs and old rows");

  bind(io, clientOptions(janitor.command("report").description("the last pass on this node")), async (ctx) => {
    const client = await ctx.client();
    const body = await client.get("/janitor/report");
    ctx.out.result(body, (data) => printJanitorReport(ctx, data.report));
  });

  bind(
    io,
    clientOptions(
      janitor
        .command("run")
        .option("--apply", "delete and compress for real (default: dry run)")
        .option("--full", "a full pass even when the disk is not under pressure")
        .description("run a pass now"),
    ),
    async (ctx) => {
      const client = await ctx.client();
      const body = await client.post("/janitor/run", { apply: Boolean(ctx.opts.apply), full: Boolean(ctx.opts.full) });
      ctx.out.result(body, (data) => printJanitorReport(ctx, data.report));
    },
  );
}

/**
 * `vespiary mcp tools`: the MCP tools a role sees (what an MCP client connected with such a token can call).
 * @param {Io} io
 * @param {Command} program
 */
export function registerMcpCommands(io, program) {
  const mcp = program.command("mcp").description("Vespiary's MCP server at <url>/mcp");
  bind(
    io,
    mcp
      .command("tools")
      .option("--role <role>", TOKEN_ROLES.join("|"), choice(TOKEN_ROLES, "role"), "admin")
      .option("--json", "print JSON")
      .description("list the tools a token role can call"),
    async (ctx) => {
      const { toolsFor } = await import("../../mcp/index.js");
      const tools = toolsFor(ctx.opts.role).map((tool) => ({
        name: tool.name,
        access: tool.access,
        description: tool.description,
      }));
      ctx.out.result({ role: ctx.opts.role, tools }, (data) =>
        ctx.out.table(
          data.tools,
          [
            { key: "name" },
            { key: "access" },
            { key: "description", get: (row) => String(row.description).split(/(?<=\.)\s/)[0], max: 90 },
          ],
          { empty: `the ${data.role} role sees no tools` },
        ),
      );
    },
  );
}
