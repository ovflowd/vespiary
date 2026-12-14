import { spawn } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";

import { InvalidArgumentError } from "commander";

import { PLATFORMS, PROVIDER_IDS } from "../../config/settings.js";
import { conflict, invalid, isVespiaryError, unavailable } from "../../core/errors.js";
import { NOTIFY_KINDS } from "../../messaging/model.js";
import { TMUX_SESSION, TMUX_SOCKET } from "../../orchestrator/tmux.js";
import { bind, choice, clientOptions, enc, examples, intArg, list } from "../context.js";
import { readSecret, readValueArg } from "../input.js";
import { formatTime } from "../io.js";
import { CliExit } from "../prompts.js";
import { patchSection, updateSection } from "../settings.js";
import { parseBoolean, parseDurationSec, parseProviderSpec } from "../values.js";

/** @import { Command } from 'commander' */
/** @import { Io } from '../io.js' */
/** @import { CommandContext } from '../context.js' */
/** @import { Client } from '../client.js' */

const PAIR_POLL_MS = 2000;
const CHANNEL_ID = "channel id (see vespiary messaging ls)";

/** Which secrets each platform's channel needs, and the flags that provide them. */
export const PLATFORM_SECRETS = /** @type {const} */ ({
  whatsapp: [],
  telegram: [{ key: "botToken", flag: "--bot-token", label: "Telegram bot token (from @BotFather)" }],
  discord: [{ key: "botToken", flag: "--bot-token", label: "Discord bot token" }],
  slack: [
    { key: "botToken", flag: "--bot-token", label: "Slack bot token (xoxb-...)" },
    { key: "appToken", flag: "--app-token", label: "Slack app-level token for Socket Mode (xapp-...)" },
  ],
});

/**
 * @param {CommandContext} ctx
 * @param {any} status
 */
function printOrchestratorStatus(ctx, status) {
  ctx.out.pairs(
    Object.entries(status)
      .filter(([key]) => key !== "attach")
      .map(([key, value]) => [
        key,
        key === "since" || key.endsWith("At") ? formatTime(/** @type {number} */ (value)) : value,
      ]),
  );
}

/**
 * @param {Io} io
 * @param {Command} program
 */
export function registerOrchestratorCommands(io, program) {
  const orchestrator = program.command("orchestrator").description("the orchestrator agent");

  bind(io, clientOptions(orchestrator.command("status").description("state, provider and session")), async (ctx) => {
    const client = await ctx.client();
    const status = await client.get("/orchestrator/status");
    ctx.out.result(status, (data) => printOrchestratorStatus(ctx, data));
  });

  for (const [name, description] of /** @type {const} */ ([
    ["start", "start the orchestrator (when enabled)"],
    ["stop", "stop the orchestrator"],
    ["restart", "restart it, continuing the last session"],
  ])) {
    bind(io, clientOptions(orchestrator.command(name).description(description)), async (ctx) => {
      const client = await ctx.client();
      const status = await client.post(`/orchestrator/${name}`);
      ctx.out.result(status, (data) => {
        ctx.out.success(`orchestrator ${name} requested`);
        printOrchestratorStatus(ctx, data);
      });
    });
  }

  bind(
    io,
    clientOptions(
      orchestrator
        .command("nudge")
        .argument("[text]", "what to type (default: the standard check-your-inbox nudge); - stdin, @file")
        .description("wake an idle orchestrator"),
    ),
    async (ctx, textArg) => {
      let text;
      if (textArg !== undefined) text = await readValueArg(ctx.io, textArg);
      const client = await ctx.client();
      const result = await client.post("/orchestrator/nudge", text ? { text } : {});
      ctx.out.result(result, () => ctx.out.success("nudged"));
    },
  );

  bind(
    io,
    clientOptions(
      orchestrator
        .command("pane")
        .option("-n, --lines <n>", "lines of scrollback (default 80)", intArg({ min: 1, max: 10_000 }))
        .description("read-only snapshot of the orchestrator's terminal"),
    ),
    async (ctx) => {
      const client = await ctx.client();
      const body = await client.get("/orchestrator/pane", { lines: ctx.opts.lines ?? 80 });
      if (!body.text) {
        const status = await client.get("/orchestrator/status");
        if (!status.session) {
          throw conflict(`no orchestrator session (state ${status.state}${status.enabled ? "" : ", disabled"})`);
        }
      }
      ctx.out.result(body, (data) => ctx.io.stdout.write(String(data.text ?? "").replace(/\n?$/, "\n")));
    },
  );

  bind(
    io,
    orchestrator
      .command("attach")
      .option("-r, --read-only", "attach without being able to type")
      .option("--socket <path>", "unix socket of the local daemon (env VESPIARY_SOCKET)")
      .option("--home <dir>", "data directory used to find the socket (env VESPIARY_HOME)")
      .description("attach to the orchestrator's tmux session on this machine (detach: Ctrl-b d)"),
    async (ctx) => {
      const client = await ctx.client();
      if (client.target.kind !== "socket") {
        throw invalid(
          "attach only works on the node running the orchestrator; ssh there and run it without VESPIARY_URL",
        );
      }
      let socket = TMUX_SOCKET;
      let session = TMUX_SESSION;
      try {
        const status = await client.get("/orchestrator/status");
        socket = status.attach?.socket ?? socket;
        session = status.attach?.session ?? session;
      } catch (error) {
        if (!(isVespiaryError(error) && error.code === "E_NOT_FOUND")) throw error;
      }
      const args = ["-L", socket, "attach-session", ...(ctx.opts.readOnly ? ["-r"] : []), "-t", session];
      const code = await new Promise((resolve, reject) => {
        const child = spawn("tmux", args, { stdio: "inherit", env: ctx.io.env });
        child.on("error", (error) => reject(invalid(`cannot run tmux: ${error.message}`)));
        child.on("exit", (exitCode) => resolve(exitCode ?? 1));
      });
      if (code !== 0) {
        throw new CliExit(Number(code), `tmux exited with ${code} (is the orchestrator running here in tmux mode?)`);
      }
    },
  );

  bind(
    io,
    clientOptions(
      orchestrator
        .command("use")
        .argument("<provider[:model]>", `${PROVIDER_IDS.join("|")}, optionally :model`, parseProviderSpec)
        .option(
          "--mode <mode>",
          "tmux (interactive, long-lived) or headless (one turn per wake)",
          choice(["tmux", "headless"], "mode"),
        )
        .option("--account <id>", 'pin an account ("auto" = pick by weight)')
        .description("switch the orchestrator's provider/model (takes effect on the next restart)"),
    ),
    async (ctx, spec) => {
      const client = await ctx.client();
      const entry = await patchSection(client, "orchestrator", {
        provider: spec.provider,
        model: spec.model,
        ...(ctx.opts.mode ? { mode: ctx.opts.mode } : {}),
        ...(ctx.opts.account ? { account: ctx.opts.account === "auto" ? null : ctx.opts.account } : {}),
      });
      ctx.out.result(entry, (data) =>
        ctx.out.success(
          `orchestrator: ${data.value.provider}${data.value.model ? `:${data.value.model}` : ""} (${data.value.mode}); ${data.value.enabled ? "run `vespiary orchestrator restart` to apply" : "it is disabled: `vespiary orchestrator enable` starts it with this"}`,
        ),
      );
    },
  );

  for (const [name, enabled] of /** @type {const} */ ([
    ["enable", true],
    ["disable", false],
  ])) {
    bind(io, clientOptions(orchestrator.command(name).description(`${name} the orchestrator`)), async (ctx) => {
      const client = await ctx.client();
      const entry = await patchSection(client, "orchestrator", { enabled });
      ctx.out.result(entry, () => ctx.out.success(`orchestrator ${name}d`));
    });
  }

  bind(
    io,
    clientOptions(
      orchestrator
        .command("prompt")
        .argument("[text]", "owner instructions appended to the built-in prompt; - stdin, @file")
        .option("--clear", "remove the appended text")
        .description("show or set the text appended to the orchestrator's instructions"),
    ),
    async (ctx, textArg) => {
      const client = await ctx.client();
      if (textArg === undefined && !ctx.opts.clear) {
        const entry = await client.get("/settings/orchestrator");
        ctx.out.result({ promptAppend: entry.value.promptAppend }, (data) =>
          ctx.out.line(data.promptAppend || "(empty)"),
        );
        return;
      }
      let text = "";
      if (!ctx.opts.clear) text = await readValueArg(ctx.io, textArg);
      const entry = await patchSection(client, "orchestrator", { promptAppend: text });
      ctx.out.result(entry, () =>
        ctx.out.success(ctx.opts.clear ? "prompt addition cleared" : "prompt addition saved"),
      );
    },
  );
}

/**
 * @param {Io} io
 * @param {Command} program
 */
export function registerSwarmCommands(io, program) {
  const swarm = program.command("swarm").description("the worker agents that run queued jobs");

  bind(io, clientOptions(swarm.command("show").description("swarm settings")), async (ctx) => {
    const client = await ctx.client();
    const entry = await client.get("/settings/swarm");
    ctx.out.result(entry, (data) => ctx.out.yaml(data.value));
  });

  /**
   * @param {string} name
   * @param {string} description
   * @param {(command: Command) => Command} define
   * @param {(...args: any[]) => Record<string, unknown> | ((draft: any) => void)} toChange
   */
  const setter = (name, description, define, toChange) => {
    bind(io, clientOptions(define(swarm.command(name).description(description))), async (ctx, ...args) => {
      const client = await ctx.client();
      const change = toChange(...args);
      const pending =
        typeof change === "function" ? updateSection(client, "swarm", change) : patchSection(client, "swarm", change);
      const entry = await pending;
      ctx.out.result(entry, () => ctx.out.success(`swarm ${name} updated`));
    });
  };

  setter(
    "use",
    "default provider/model for jobs",
    (command) => command.argument("<provider[:model]>", PROVIDER_IDS.join("|"), parseProviderSpec),
    (spec) => ({ provider: spec.provider, model: spec.model }),
  );
  setter(
    "max-jobs",
    "concurrent jobs per node",
    (command) => command.argument("<n>", "0 pauses the swarm", intArg({ min: 0, max: 256 })),
    (n) => ({ maxConcurrentJobs: n }),
  );
  setter(
    "attempts",
    "tries before a failing job is parked",
    (command) => command.argument("<n>", "1-20", intArg({ min: 1, max: 20 })),
    (n) => ({ maxAttempts: n }),
  );
  setter(
    "timeout",
    "job timeout in minutes",
    (command) => command.argument("<minutes>", "minutes", intArg({ min: 1, max: 10_080 })),
    (minutes) => ({ jobTimeoutMin: minutes }),
  );
  setter(
    "mode",
    "default job mode",
    (command) => command.argument("<mode>", "rw|ro", choice(["rw", "ro"], "mode")),
    (mode) => ({ defaultMode: mode }),
  );
  setter(
    "review",
    "adversarial review of job results: on, off, rounds <n>, provider <id|default>",
    (command) =>
      command
        .argument("<action>", "on|off|rounds|provider")
        .argument("[value]", "rounds: 1-20; provider: an id or default"),
    (action, value) => {
      if (action === "on" || action === "off") return { review: { enabled: action === "on" } };
      if (action === "rounds") return { review: { maxRounds: intArg({ min: 1, max: 20 })(value ?? "") } };
      if (action === "provider") {
        if (!value) throw new InvalidArgumentError("give a provider or default");
        return { review: { provider: value === "default" ? null : parseProviderSpec(value).provider } };
      }
      throw new InvalidArgumentError("review takes on, off, rounds <n> or provider <id|default>");
    },
  );
}

/**
 * Renders a WhatsApp pairing QR (drawn by the daemon as terminal text) and polls until the channel connects.
 * @param {CommandContext} ctx
 * @param {Client} client
 * @param {string} id
 * @param {{ timeoutMs: number, phone?: string }} options
 */
async function pair(ctx, client, id, options) {
  const controller = new AbortController();
  const onSignal = () => controller.abort();
  process.once("SIGINT", onSignal);
  const deadline = Date.now() + options.timeoutMs;
  let shown = null;
  try {
    let state = await client.post(`/messaging/channels/${enc(id)}/pair`, {
      format: "terminal",
      ...(options.phone ? { phone: options.phone } : {}),
    });
    while (!controller.signal.aborted) {
      if (state.status === "connected") {
        ctx.out.result({ id, status: "connected" }, () => ctx.out.success(`${id} paired and connected`));
        return;
      }
      const current = state.code ?? state.qr;
      if (current && current !== shown) {
        shown = current;
        if (ctx.opts.json) {
          ctx.io.stdout.write(`${JSON.stringify({ id, status: state.status, qr: state.qr, code: state.code })}\n`);
        } else if (state.code) {
          ctx.out.line(
            `On the phone: WhatsApp → Settings → Linked devices → Link with phone number, enter ${ctx.out.style("bold", state.code)}`,
          );
        } else {
          ctx.out.line("Scan with WhatsApp → Settings → Linked devices → Link a device:");
          ctx.io.stdout.write(ctx.io.stdout.isTTY && state.terminal ? state.terminal : `${state.qr}\n`);
        }
      }
      if (Date.now() > deadline) throw new CliExit(1, `pairing ${id} timed out (status ${state.status})`);
      try {
        await sleep(PAIR_POLL_MS, undefined, { signal: controller.signal });
      } catch {
        break;
      }
      state = await client.get(`/messaging/channels/${enc(id)}/qr`, { format: "terminal" });
    }
    throw new CliExit(130, "pairing interrupted");
  } finally {
    process.off("SIGINT", onSignal);
  }
}

/**
 * `key=value` → [key, value] (commander argParser for repeated options).
 * @param {string} value
 * @param {[string, string][] | undefined} previous
 * @returns {[string, string][]}
 */
function keyValue(value, previous) {
  const eq = value.indexOf("=");
  if (eq < 1) throw new InvalidArgumentError("expected key=value");
  return [...(previous ?? []), [value.slice(0, eq), value.slice(eq + 1)]];
}

/**
 * @param {Io} io
 * @param {Command} program
 */
export function registerMessagingCommands(io, program) {
  const messaging = program.command("messaging").description("WhatsApp, Telegram, Discord and Slack channels");

  bind(
    io,
    clientOptions(messaging.command("ls").alias("list").description("channels and their connection status")),
    async (ctx) => {
      const client = await ctx.client();
      const body = await client.get("/messaging/channels");
      ctx.out.result(body, (data) =>
        ctx.out.table(
          data.channels,
          [
            { key: "id" },
            { key: "platform" },
            { key: "status" },
            { key: "account", max: 30 },
            { key: "group", max: 30 },
            { key: "progress", get: (row) => (row.progress ? "yes" : "no") },
            { key: "commands", get: (row) => (row.commands ? "yes" : "no") },
            { key: "dm", get: (row) => (row.dm ? "yes" : "no") },
            { key: "detail", max: 40 },
          ],
          { empty: "no channels: add one with `vespiary messaging add <platform>`" },
        ),
      );
    },
  );

  bind(
    io,
    clientOptions(messaging.command("show").argument("<id>", CHANNEL_ID).description("one channel (secrets as refs)")),
    async (ctx, id) => {
      const client = await ctx.client();
      const channel = await client.get(`/messaging/channels/${enc(id)}`);
      ctx.out.result(channel);
    },
  );

  bind(
    io,
    clientOptions(
      examples(
        messaging
          .command("add")
          .argument("<platform>", PLATFORMS.join("|"), choice(PLATFORMS, "platform"))
          .option("--id <id>", "channel id (default: the platform name)")
          .option("--label <label>", "display label")
          .option("--group <id>", "group/channel id for progress and commands (see `messaging groups`)")
          .option("--bot-token [value]", "Telegram/Discord/Slack bot token: - (stdin or prompt), @file or env:NAME")
          .option("--app-token [value]", "Slack app-level token (Socket Mode): -, @file or env:NAME")
          .option("--no-progress", "do not post job progress to the group")
          .option("--no-commands", "ignore /commands")
          .option("--no-dm", "ignore direct messages")
          .option("--option <key=value>", "platform-specific option (repeatable)", keyValue)
          .option("--disabled", "add it disabled")
          .description("add a chat channel"),
        [
          "vespiary messaging add telegram --bot-token env:TELEGRAM_BOT_TOKEN --group -1001234567890",
          "vespiary messaging add whatsapp && vespiary messaging pair whatsapp",
          "vespiary messaging add slack --bot-token @/run/keys/slack-bot --app-token -",
        ],
      ),
    ),
    async (ctx, platform) => {
      /** @type {Record<string, string>} */
      const secrets = {};
      for (const { key, flag, label } of PLATFORM_SECRETS[/** @type {keyof typeof PLATFORM_SECRETS} */ (platform)]) {
        const option = key === "botToken" ? ctx.opts.botToken : ctx.opts.appToken;
        if (option === undefined && !ctx.interactive) throw invalid(`${platform} needs ${flag} (-, @file or env:NAME)`);
        secrets[key] = await readSecret({ io: ctx.io, out: ctx.out, flag, value: option ?? true, label });
      }
      const client = await ctx.client();
      const channel = await client.post("/messaging/channels", {
        ...(ctx.opts.id ? { id: ctx.opts.id } : {}),
        platform,
        enabled: !ctx.opts.disabled,
        label: ctx.opts.label ?? "",
        group: ctx.opts.group ?? null,
        progress: ctx.opts.progress,
        commands: ctx.opts.commands,
        dm: ctx.opts.dm,
        secrets,
        options: Object.fromEntries(ctx.opts.option ?? []),
      });
      ctx.out.result(channel, (data) => {
        ctx.out.success(`added ${platform} channel ${data.id}`);
        if (platform === "whatsapp") ctx.out.info(`next: vespiary messaging pair ${data.id}`);
        else if (!data.group) {
          ctx.out.info(
            `next: vespiary messaging groups ${data.id}, then vespiary messaging use-group ${data.id} <group>`,
          );
        }
      });
    },
  );

  bind(
    io,
    clientOptions(
      messaging
        .command("rm")
        .alias("remove")
        .argument("<id>", CHANNEL_ID)
        .description("remove a channel, its secrets and session"),
      { yes: true },
    ),
    async (ctx, id) => {
      await ctx.confirm(`Remove channel ${id}?`);
      const client = await ctx.client();
      await client.delete(`/messaging/channels/${enc(id)}`);
      ctx.out.result({ id, deleted: true }, () => ctx.out.success(`removed ${id}`));
    },
  );

  for (const [name, enabled] of /** @type {const} */ ([
    ["enable", true],
    ["disable", false],
  ])) {
    bind(
      io,
      clientOptions(messaging.command(name).argument("<id>", CHANNEL_ID).description(`${name} a channel`)),
      async (ctx, id) => {
        const client = await ctx.client();
        const channel = await client.patch(`/messaging/channels/${enc(id)}`, { enabled });
        ctx.out.result(channel, () => ctx.out.success(`${id} ${name}d`));
      },
    );
  }

  bind(
    io,
    clientOptions(
      messaging
        .command("set")
        .argument("<id>", CHANNEL_ID)
        .argument("<key>", "label|progress|commands|dm|option.<name>|secret.<name>")
        .argument("<value>", "booleans on/off; option values -/@file; secrets as -, @file or env:NAME (null removes)")
        .description("change one channel field"),
    ),
    async (ctx, id, key, raw) => {
      /** @type {Record<string, unknown>} */
      let patch;
      if (key === "label") patch = { label: raw };
      else if (["progress", "commands", "dm", "enabled"].includes(key)) patch = { [key]: parseBoolean(raw) };
      else if (key.startsWith("option.") && key.length > 7) {
        const value = await readValueArg(ctx.io, raw);
        patch = { options: { [key.slice(7)]: value } };
      } else if (key.startsWith("secret.") && key.length > 7) {
        let value = null;
        if (raw !== "null") value = await readSecret({ io: ctx.io, out: ctx.out, flag: key, value: raw });
        patch = { secrets: { [key.slice(7)]: value } };
      } else throw invalid("key must be label, progress, commands, dm, enabled, option.<name> or secret.<name>");
      const client = await ctx.client();
      const channel = await client.patch(`/messaging/channels/${enc(id)}`, patch);
      ctx.out.result(channel, () => ctx.out.success(`${id} ${key} updated`));
    },
  );

  bind(
    io,
    clientOptions(
      messaging
        .command("use-group")
        .argument("<id>", CHANNEL_ID)
        .argument("<group>", "group/channel id from `messaging groups` (none to clear)")
        .description("set the group used for progress, commands and approvals"),
    ),
    async (ctx, id, group) => {
      const client = await ctx.client();
      const channel = await client.post(`/messaging/channels/${enc(id)}/group`, {
        group: group === "none" ? null : group,
      });
      ctx.out.result(channel, () => ctx.out.success(`${id} now uses group ${channel.group ?? "(none)"}`));
    },
  );

  bind(
    io,
    clientOptions(
      messaging.command("status").argument("<id>", CHANNEL_ID).description("connection status of a channel"),
    ),
    async (ctx, id) => {
      const client = await ctx.client();
      const status = await client.get(`/messaging/channels/${enc(id)}/status`);
      ctx.out.result(status);
    },
  );

  bind(
    io,
    clientOptions(
      messaging
        .command("test")
        .argument("<id>", CHANNEL_ID)
        .option("--text <text>", "message to send")
        .description("send a test message to the group"),
    ),
    async (ctx, id) => {
      const client = await ctx.client();
      const result = await client.post(
        `/messaging/channels/${enc(id)}/test`,
        ctx.opts.text ? { text: ctx.opts.text } : {},
      );
      ctx.out.result(result, () => ctx.out.success(`test message sent through ${id}`));
    },
  );

  bind(
    io,
    clientOptions(
      messaging
        .command("notify")
        .argument("<text>", "message text: - reads stdin, @file a file")
        .option("--kind <kind>", NOTIFY_KINDS.join("|"), choice(NOTIFY_KINDS, "kind"), "info")
        .option("--to <names>", "people or roles to mention (comma-separated)", list)
        .option("--dm", "send privately to --to instead of the groups")
        .option("--channel <id>", "only this channel")
        .option("--title <text>", "a short heading")
        .description("send a message to the humans, as the orchestrator does"),
    ),
    async (ctx, text) => {
      const body = await readValueArg(ctx.io, text);
      const client = await ctx.client();
      const queued = await client.post("/messaging/notify", {
        kind: ctx.opts.kind,
        text: body,
        to: ctx.opts.to ?? [],
        dm: Boolean(ctx.opts.dm),
        channel: ctx.opts.channel ?? null,
        title: ctx.opts.title ?? null,
      });
      ctx.out.result(queued, () => ctx.out.success("queued for delivery"));
    },
  );

  bind(
    io,
    clientOptions(messaging.command("platforms").description("supported platforms and the secrets each needs")),
    async (ctx) => {
      const client = await ctx.client();
      const body = await client.get("/messaging/platforms");
      ctx.out.result(body, (data) =>
        ctx.out.table(data.platforms, [
          { key: "platform" },
          { key: "secrets", get: (row) => row.secrets.map((/** @type {any} */ item) => item.key ?? item).join(", ") },
          { key: "pairing", get: (row) => (row.pairing ? "QR / phone code" : "") },
          { key: "groupHint", label: "group id" },
        ]),
      );
    },
  );

  bind(
    io,
    clientOptions(
      messaging
        .command("pair")
        .argument("<id>", CHANNEL_ID)
        .option("--phone <number>", "link with a phone-number code instead of a QR (international format)")
        .option("--timeout <duration>", "give up after (default 5m)", parseDurationSec)
        .description("pair a WhatsApp channel: shows the QR code here until it connects"),
    ),
    async (ctx, id) => {
      const client = await ctx.client();
      await pair(ctx, client, id, { timeoutMs: (ctx.opts.timeout ?? 300) * 1000, phone: ctx.opts.phone });
    },
  );

  bind(
    io,
    clientOptions(
      messaging
        .command("qr")
        .argument("<id>", CHANNEL_ID)
        .option(
          "--format <format>",
          "terminal (default on a terminal), svg or raw (default otherwise)",
          choice(["terminal", "svg", "raw"], "format"),
        )
        .description("the current pairing QR code of a WhatsApp channel, once (pair waits for the scan)"),
    ),
    async (ctx, id) => {
      const client = await ctx.client();
      // The terminal rendering draws with ANSI colours, which is noise in a file or a log.
      const format = ctx.opts.format ?? (ctx.io.stdout.isTTY ? "terminal" : "raw");
      const state = await client.get(`/messaging/channels/${enc(id)}/qr`, { format });
      ctx.out.result(state, (data) => {
        if (data.code) {
          ctx.out.line(`phone pairing code: ${data.code}`);
          return;
        }
        if (!data.qr) {
          ctx.out.info(`no pairing in progress (status ${data.status}): run \`vespiary messaging pair ${id}\``);
          return;
        }
        ctx.io.stdout.write(format === "svg" ? data.svg : format === "terminal" ? data.terminal : `${data.qr}\n`);
      });
    },
  );

  for (const [name, path, empty] of /** @type {const} */ ([
    ["groups", "groups", "no groups visible: add the bot to a group first"],
    ["members", "members", "no members visible"],
  ])) {
    bind(
      io,
      clientOptions(messaging.command(name).argument("<id>", CHANNEL_ID).description(`${name} the bot can see`)),
      async (ctx, id) => {
        const client = await ctx.client();
        const body = await client.get(`/messaging/channels/${enc(id)}/${path}`);
        if ((body[name] ?? []).length === 0) {
          // A channel whose start failed lists nothing, which must not read as "add the bot to a group".
          const channel = await client.get(`/messaging/channels/${enc(id)}/status`);
          if (channel.status !== "connected") {
            throw unavailable(`${id} is ${channel.status}${channel.detail ? `: ${channel.detail}` : ""}`);
          }
        }
        ctx.out.result(body, (data) => {
          const rows = data[name] ?? [];
          const keys = [...new Set(rows.flatMap((/** @type {object} */ row) => Object.keys(row)))].filter(
            (key) => typeof rows[0]?.[key] !== "object",
          );
          ctx.out.table(
            rows,
            keys.map((key) => ({ key })),
            { empty },
          );
        });
      },
    );
  }

  for (const [name, description] of /** @type {const} */ ([
    ["connect", "connect a channel now"],
    ["disconnect", "disconnect a channel until the next connect or restart"],
    ["logout", "forget the linked WhatsApp session (pair again afterwards)"],
  ])) {
    bind(
      io,
      clientOptions(messaging.command(name).argument("<id>", CHANNEL_ID).description(description)),
      async (ctx, id) => {
        const client = await ctx.client();
        const result = await client.post(`/messaging/channels/${enc(id)}/${name}`);
        ctx.out.result(result, (data) => ctx.out.success(`${id}: ${data?.status ?? name}`));
      },
    );
  }

  bind(
    io,
    clientOptions(
      messaging
        .command("brief")
        .option("--send", "post it to the groups now")
        .description("the daily brief (preview or send)"),
    ),
    async (ctx) => {
      const client = await ctx.client();
      const request = ctx.opts.send ? client.post("/messaging/brief") : client.get("/messaging/brief");
      const body = await request;
      ctx.out.result(body, (data) => {
        ctx.out.line(data.text);
        if (ctx.opts.send) ctx.out.success("brief queued for delivery");
      });
    },
  );

  bind(
    io,
    clientOptions(
      messaging
        .command("progress")
        .argument("<level>", "quiet|normal|verbose", choice(["quiet", "normal", "verbose"], "level"))
        .option("--brief <time>", "daily brief time HH:MM, or off")
        .description("how much job progress is posted to groups"),
    ),
    async (ctx, level) => {
      /** @type {Record<string, unknown>} */
      const progress = { level };
      if (ctx.opts.brief !== undefined) {
        if (ctx.opts.brief !== "off" && !/^([01]\d|2[0-3]):[0-5]\d$/.test(ctx.opts.brief)) {
          throw invalid("--brief takes HH:MM or off");
        }
        progress.dailyBrief = ctx.opts.brief === "off" ? null : ctx.opts.brief;
      }
      const client = await ctx.client();
      const entry = await patchSection(client, "messaging", { progress });
      ctx.out.result(entry, () => ctx.out.success(`progress ${level}`));
    },
  );

  bind(
    io,
    clientOptions(
      messaging
        .command("approvals")
        .option("--timeout <duration>", "how long an approval waits, e.g. 10m", parseDurationSec)
        .option("--in-dm <on|off>", "accept approval replies in direct messages")
        .option("--reactions <on|off>", "accept 👍/👎 reactions")
        .description("how approvals are asked and answered in chat"),
    ),
    async (ctx) => {
      /** @type {Record<string, unknown>} */
      const approvals = {};
      if (ctx.opts.timeout) approvals.timeoutSec = ctx.opts.timeout;
      if (ctx.opts.inDm !== undefined) approvals.inDm = parseBoolean(ctx.opts.inDm);
      if (ctx.opts.reactions !== undefined) approvals.reactions = parseBoolean(ctx.opts.reactions);
      if (Object.keys(approvals).length === 0) throw invalid("give --timeout, --in-dm or --reactions");
      const client = await ctx.client();
      const entry = await patchSection(client, "messaging", { approvals });
      ctx.out.result(entry, () => ctx.out.success("approval settings updated"));
    },
  );

  bind(
    io,
    clientOptions(
      messaging
        .command("voice")
        .argument("<transcriber>", "none|openai|whisper-cpp", choice(["none", "openai", "whisper-cpp"], "transcriber"))
        .option("--api-key [value]", "OpenAI-compatible API key: -, @file or env:NAME")
        .option("--model <model>", "transcription model (openai) or model file (whisper-cpp)")
        .option("--base-url <url>", "OpenAI-compatible base URL")
        .option("--binary <path>", "whisper-cli binary")
        .description("transcribe voice notes"),
    ),
    async (ctx, transcriber) => {
      /** @type {Record<string, any>} */
      const voice = { transcriber: transcriber === "whisper-cpp" ? "whisperCpp" : transcriber };
      if (transcriber === "openai") {
        voice.openai = {};
        if (ctx.opts.model) voice.openai.model = ctx.opts.model;
        if (ctx.opts.baseUrl) voice.openai.baseUrl = ctx.opts.baseUrl;
        if (ctx.opts.apiKey !== undefined) {
          voice.openai.apiKey = await readSecret({
            io: ctx.io,
            out: ctx.out,
            flag: "--api-key",
            value: ctx.opts.apiKey,
          });
        }
      } else if (transcriber === "whisper-cpp") {
        voice.whisperCpp = {};
        if (ctx.opts.binary) voice.whisperCpp.binary = ctx.opts.binary;
        if (ctx.opts.model) voice.whisperCpp.model = ctx.opts.model;
      }
      const client = await ctx.client();
      const entry = await patchSection(client, "messaging", { voice });
      ctx.out.result(entry, () => ctx.out.success(`voice transcription: ${transcriber}`));
    },
  );
}
