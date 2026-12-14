import { resolve } from "node:path";

import { loadBootstrapConfig } from "../../config/bootstrap.js";
import { invalid } from "../../core/errors.js";
import { resolveHome } from "../../core/paths.js";
import { VERSION } from "../../core/version.js";
import { requestSetupCode } from "../bootstrap.js";
import { completionScript, SHELLS } from "../completion.js";
import { bind, choice, clientOptions, examples, list } from "../context.js";
import { runDoctor } from "../doctor.js";
import { AGENT_NAMES, parseAgentList, planAgentInstall, runAgentInstall, userNpmPrefix } from "../installers.js";
import { formatTime } from "../io.js";
import { CliExit } from "../prompts.js";
import { installService } from "../service.js";

/** @import { Command } from 'commander' */
/** @import { Io } from '../io.js' */
/** @import { CommandContext } from '../context.js' */

/**
 * @param {unknown} code
 */
function exitWith(code) {
  if (typeof code === "number" && code !== 0) throw new CliExit(code);
}

/**
 * @param {CommandContext} ctx
 * @param {any} status
 */
function printStatus(ctx, status) {
  const { out } = ctx;
  const orchestrator = status.orchestrator ?? {};
  const jobs = status.jobs ?? {};
  const usage = status.usage?.today ?? {};
  out.pairs([
    [
      "node",
      `${status.node.name} (${status.node.id}) ${status.node.mode}${status.node.leader ? ", leader" : ""}${status.node.draining ? ", draining" : ""}`,
    ],
    ["version", status.node.version],
    [
      "orchestrator",
      `${orchestrator.state ?? "unknown"}${orchestrator.at ? ` since ${formatTime(orchestrator.at)}` : ""}`,
    ],
    [
      "jobs",
      Object.entries(jobs)
        .map(([state, count]) => `${state} ${count}`)
        .join(", ") || "none",
    ],
    ["requests", `${status.requests?.open ?? 0} open`],
    ["approvals", `${status.approvals?.pending ?? 0} pending`],
    [
      "tokens today",
      `${usage.inputTokens ?? 0} in / ${usage.outputTokens ?? 0} out${usage.costUsd ? `, $${Number(usage.costUsd).toFixed(2)}` : ""}`,
    ],
    ["nodes", `${status.nodes?.total ?? 0}${status.nodes?.draining ? ` (${status.nodes.draining} draining)` : ""}`],
  ]);
}

/**
 * @param {Io} io
 * @param {Command} program
 */
export function registerSystemCommands(io, program) {
  bind(
    io,
    program
      .command("daemon")
      .description("run the Vespiary daemon in the foreground")
      .option("--config <file>", "bootstrap config file (default: $VESPIARY_HOME/config.yaml)")
      .option("--home <dir>", "data directory (default: $VESPIARY_HOME)"),
    async (ctx) => {
      const { startDaemon } = await import("../../daemon.js");
      await startDaemon({
        env: ctx.io.env,
        configFile: ctx.opts.config ? resolve(ctx.io.cwd, ctx.opts.config) : undefined,
        home: ctx.opts.home ? resolve(ctx.io.cwd, ctx.opts.home) : undefined,
      });
    },
  );

  bind(
    io,
    clientOptions(program.command("status").description("overview: node, orchestrator, queue, usage")),
    async (ctx) => {
      const client = await ctx.client();
      const status = await client.get("/status");
      ctx.out.result(status, (data) => printStatus(ctx, data));
    },
  );

  bind(
    io,
    clientOptions(
      program
        .command("doctor")
        .option("--config <file>", "bootstrap config file")
        .description("check this installation"),
    ),
    async (ctx) => {
      const checks = await runDoctor({
        env: ctx.io.env,
        home: ctx.opts.home ? resolve(ctx.io.cwd, ctx.opts.home) : undefined,
        configFile: ctx.opts.config ? resolve(ctx.io.cwd, ctx.opts.config) : undefined,
        client: ctx.client,
      });
      const failed = checks.filter((check) => check.status === "fail").length;
      ctx.out.result({ ok: failed === 0, checks }, (data) => {
        const marks = { ok: ["green", "✓"], warn: ["yellow", "!"], fail: ["red", "✗"], skip: ["dim", "-"] };
        for (const check of data.checks) {
          const [color, mark] = /** @type {[import('../io.js').StyleFormat, string]} */ (marks[check.status]);
          ctx.out.line(`${ctx.out.style(color, mark)} ${check.label.padEnd(16)} ${check.detail}`);
        }
      });
      if (failed > 0) throw new CliExit(1);
    },
  );

  bind(
    io,
    clientOptions(
      program.command("setup-code").description("one-time code for registering the first dashboard passkey"),
    ),
    async (ctx) => {
      const client = await ctx.client();
      const result = await requestSetupCode(client);
      ctx.out.result(result, (data) => {
        if (data.completed) {
          ctx.out.info("Setup is complete. Add passkeys from the dashboard or with `vespiary auth invite`.");
        } else {
          ctx.out.line(
            `${ctx.out.style("bold", data.code)}  ${ctx.out.style("dim", `(expires ${formatTime(data.expiresAt)})`)}`,
          );
        }
      });
    },
  );

  bind(io, program.command("version").option("--json", "print JSON").description("print the version"), async (ctx) => {
    ctx.out.result({ version: VERSION, node: process.versions.node }, (data) => ctx.out.line(data.version));
  });

  registerInstallCommands(io, program);
  registerInternalCommands(io, program);
}

/**
 * @param {Io} io
 * @param {Command} program
 */
function registerInstallCommands(io, program) {
  const install = program.command("install").description("install agent CLIs, a systemd service or shell completion");

  bind(
    io,
    examples(
      install
        .command("agents")
        .argument("<agents>", `comma-separated: ${AGENT_NAMES.join(",")} (name@version to pin)`, list)
        .option(
          "--method <method>",
          "npm (default, official packages) or native (vendor install scripts)",
          choice(["npm", "native"], "method"),
        )
        .option("--prefix <dir>", "npm prefix (default: npm's global prefix if writable, else ~/.local)")
        .option("--print", "only print what would run")
        .option("--json", "print JSON")
        .description("install agent CLIs for this user, without sudo"),
      ["vespiary install agents claude,codex", "vespiary install agents codex@0.177.3 --print"],
    ),
    async (ctx, names) => {
      const requests = parseAgentList(names);
      let prefix = ctx.opts.prefix ? resolve(ctx.io.cwd, ctx.opts.prefix) : null;
      if (!prefix) prefix = await userNpmPrefix(ctx.io.env);
      const steps = planAgentInstall(requests, { method: ctx.opts.method ?? "npm", prefix, env: ctx.io.env });
      if (ctx.opts.print) {
        ctx.out.result({ steps }, (data) => {
          for (const step of data.steps) {
            ctx.out.line(
              step.script
                ? `curl -fsSL ${step.script} -o install.sh && bash install.sh ${step.args.join(" ")}`.trim()
                : [step.command, ...step.args].join(" "),
            );
          }
        });
        return;
      }
      const results = await runAgentInstall(steps, {
        env: ctx.io.env,
        onStep: (step) => ctx.out.info(`installing ${step.agent} (${step.method})...`),
      });
      ctx.out.result({ agents: results }, (data) => {
        for (const result of data.agents) {
          if (result.ok) {
            ctx.out.success(`${result.agent} ${result.version} at ${result.binary}`);
            ctx.out.line(`  next: ${result.login}`);
          } else ctx.out.error(`${result.agent}: ${result.error}`);
        }
        if (
          !(ctx.io.env.PATH ?? "").split(":").includes(resolve(prefix, "bin")) &&
          data.agents.some((agent) => agent.method === "npm")
        ) {
          ctx.out.warn(
            `${resolve(prefix, "bin")} is not on your PATH; add it (the systemd unit already includes ~/.local/bin)`,
          );
        }
      });
      if (results.some((result) => !result.ok)) throw new CliExit(1);
    },
  );

  bind(
    io,
    install
      .command("service")
      .option("--systemd-user", "a user unit (default unless root; no root needed)")
      .option("--systemd-system", "a system unit (needs root)")
      .option("--user <name>", "system unit: account to run as (default: the current user)")
      .option("--print", "print the unit instead of installing it")
      .option("--no-start", "enable without starting")
      .option("--home <dir>", "data directory the service uses (default: $VESPIARY_HOME)")
      .option("--config <file>", "bootstrap config file, when not $VESPIARY_HOME/config.yaml")
      .option("--json", "print JSON")
      .description("install a systemd unit for the daemon"),
    async (ctx) => {
      if (ctx.opts.systemdUser && ctx.opts.systemdSystem) throw invalid("choose --systemd-user or --systemd-system");
      const scope = ctx.opts.systemdSystem || (!ctx.opts.systemdUser && process.getuid?.() === 0) ? "system" : "user";
      const config = await loadBootstrapConfig({
        env: ctx.io.env,
        home: ctx.opts.home ? resolve(ctx.io.cwd, ctx.opts.home) : undefined,
        configFile: ctx.opts.config ? resolve(ctx.io.cwd, ctx.opts.config) : undefined,
      });
      const result = await installService({
        scope,
        print: ctx.opts.print,
        start: ctx.opts.start,
        user: ctx.opts.user,
        home: config.home,
        configFile: ctx.opts.config ? config.configFile : null,
        env: ctx.io.env,
      });
      ctx.out.result(result, (data) => {
        if (data.file === "printed") {
          ctx.io.stdout.write(data.unit);
          return;
        }
        ctx.out.success(`${data.path} ${data.file}`);
        if (data.systemctl?.ok) ctx.out.success(data.systemctl.steps.join(" && "));
        for (const hint of data.hints) ctx.out.warn(hint);
      });
    },
  );

  bind(
    io,
    install
      .command("completion")
      .argument("<shell>", SHELLS.join("|"), choice(SHELLS, "shell"))
      .description("print a shell completion script"),
    async (ctx, shell) => {
      ctx.io.stdout.write(completionScript(program, shell));
    },
  );
}

/**
 * Entry points for hooks and launchers, hidden from help. Imported lazily so ordinary commands start fast.
 * @param {Io} io
 * @param {Command} program
 */
function registerInternalCommands(io, program) {
  bind(
    io,
    program
      .command("gate", { hidden: true })
      .option("--scope <scope>", "who is calling, recorded in the audit log: orchestrator or job", "orchestrator")
      .option("--config <file>", "gate config written by the daemon")
      .description("Claude Code PreToolUse hook (reads the hook JSON on stdin)"),
    async (ctx) => {
      const { runGate } = await import("../../security/gate.js");
      const code = await runGate({
        scope: ctx.opts.scope,
        configFile: ctx.opts.config ? resolve(ctx.io.cwd, ctx.opts.config) : undefined,
        stdin: ctx.io.stdin,
        stdout: ctx.io.stdout,
        env: ctx.io.env,
      });
      exitWith(code);
    },
  );

  bind(
    io,
    program
      .command("exec-wrapper", { hidden: true })
      .option("--job <id>", "job id")
      .option("--socket", "read the launch request from the connection on stdin (vespiary-agent@.service)")
      .option("--home <dir>", "data directory (default: $VESPIARY_HOME)")
      .description("runs one job's agent process, detached from the daemon"),
    async (ctx) => {
      const home = ctx.opts.home ? resolve(ctx.io.cwd, ctx.opts.home) : resolveHome(ctx.io.env);
      if (ctx.opts.socket) {
        const { serveAgentRequest } = await import("../../executor/isolation.js");
        const code = await serveAgentRequest({ home });
        exitWith(code);
        return;
      }
      if (!ctx.opts.job) throw invalid("exec-wrapper needs --job or --socket");
      const { runExecWrapper } = await import("../../executor/wrapper.js");
      const code = await runExecWrapper({ jobId: ctx.opts.job, home, env: ctx.io.env });
      exitWith(code);
    },
  );

  const sign = program
    .command("sign", { hidden: true })
    .description("gpg.ssh.program shim: forwards a signing request to the signer")
    .helpOption(false)
    .allowUnknownOption()
    .allowExcessArguments()
    .passThroughOptions()
    .argument("[args...]");
  sign.action(async (args) => {
    const { runSign } = await import("../../security/signer.js");
    const code = await runSign({ args: args ?? [], env: io.env, stderr: io.stderr });
    exitWith(code);
  });
}
