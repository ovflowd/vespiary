import { existsSync } from "node:fs";
import { userInfo } from "node:os";
import { isAbsolute, resolve } from "node:path";

import { InvalidArgumentError } from "commander";

import { PLATFORMS, PROVIDER_IDS } from "../../config/settings.js";
import { invalid } from "../../core/errors.js";
import { resolveHome } from "../../core/paths.js";
import { PERSON_ROLES } from "../../services/people.js";
import { PROJECT_NAME } from "../../services/projects.js";
import { homePrefix, initConfigFile, readInitFile, runInit, SERVICE_KINDS } from "../bootstrap.js";
import { bind, choice, collect, examples, intArg, list } from "../context.js";
import { readSecret } from "../input.js";
import { AGENTS, AGENT_NAMES, parseAgentList } from "../installers.js";
import { formatTime } from "../io.js";
import { which } from "../system.js";
import { parseProviderSpec } from "../values.js";
import { PLATFORM_SECRETS } from "./runtime.js";

/** @import { Command } from 'commander' */
/** @import { Io } from '../io.js' */
/** @import { CommandContext } from '../context.js' */
/** @import { InitInput, InitReport, ChannelInput } from '../bootstrap.js' */

/**
 * `7700`, `0.0.0.0:7700`, `[::1]:7700` → host and port.
 * @param {string} value
 */
export function parseListen(value) {
  const match = /^(?:(\[[^\]]+\]|[^:]+):)?(\d{1,5})$/.exec(value.trim());
  const port = Number(match?.[2]);
  if (!match || port > 65_535) throw new InvalidArgumentError("expected [host:]port, e.g. 127.0.0.1:7700");
  return { host: (match[1] ?? "127.0.0.1").replace(/^\[(.*)\]$/, "$1"), port };
}

/**
 * Splits `source@branch`, leaving the `@` of scp-style (`git@host:repo`) and URL user info (`https://u@host/`) alone.
 * @param {string} value
 * @returns {{ source: string, branch: string | null }}
 */
export function splitBranch(value) {
  const at = value.lastIndexOf("@");
  if (at <= 0) return { source: value, branch: null };
  const source = value.slice(0, at);
  const branch = value.slice(at + 1);
  if (!branch || branch.includes(":")) return { source: value, branch: null };
  const scheme = /^[a-z][a-z0-9+.-]*:\/\//i.exec(value);
  if (scheme) {
    const authorityEnd = value.indexOf("/", scheme[0].length);
    if (authorityEnd === -1 || at < authorityEnd) return { source: value, branch: null };
  } else if (/^[\w.-]+$/.test(source)) {
    return { source: value, branch: null };
  }
  return { source, branch };
}

/**
 * `name=<git-url|path>[@branch]` → a project seed entry. Relative paths resolve against `cwd`.
 * @param {string} value
 * @param {string} cwd
 */
export function parseProjectArg(value, cwd) {
  const eq = value.indexOf("=");
  if (eq < 1) throw invalid(`--project expects name=<git-url|path>[@branch], got ${JSON.stringify(value)}`);
  const name = value.slice(0, eq);
  if (!PROJECT_NAME.test(name)) {
    throw invalid(`project name ${JSON.stringify(name)}: lower-case letters, digits, . - _`);
  }
  const { source, branch } = splitBranch(value.slice(eq + 1));
  const git = /^(https?|ssh|git|file):\/\//.test(source) || /^[\w.-]+@[\w.-]+:[\w./~-]+$/.test(source);
  if (git) return { name, sourceKind: "git", source, ...(branch ? { defaultBranch: branch } : {}) };
  const path = isAbsolute(source) ? source : resolve(cwd, source);
  if (!existsSync(path)) throw invalid(`--project ${name}: ${path} does not exist`);
  return { name, sourceKind: "path", source: path, ...(branch ? { defaultBranch: branch } : {}) };
}

/**
 * `Ana:owner,approver` → a person seed entry (the name may contain spaces; roles follow the last colon). The roles
 * are required like `people add --role`: a bare name must not silently become an owner.
 * @param {string} value
 */
export function parsePersonArg(value) {
  const colon = value.lastIndexOf(":");
  const name = (colon === -1 ? value : value.slice(0, colon)).trim();
  const roles = colon === -1 ? [] : list(value.slice(colon + 1), []);
  if (!name) throw invalid("--person needs a name");
  if (roles.length === 0) {
    throw invalid(`--person expects name:role[,role] (${PERSON_ROLES.join(", ")}); use --owner <name> for the owner`);
  }
  for (const role of roles) choice(PERSON_ROLES, "role")(role);
  return { name, roles };
}

/**
 * `claude=env:ANTHROPIC_API_KEY`, `claude:oauth=-`, `codex:login`, `grok=@/run/keys/xai` → provider, kind, source.
 * @param {string} value
 */
export function parseAccountArg(value) {
  const eq = value.indexOf("=");
  const head = eq === -1 ? value : value.slice(0, eq);
  const source = eq === -1 ? null : value.slice(eq + 1);
  const [provider = "", kindText = ""] = head.split(":");
  if (!(/** @type {readonly string[]} */ (PROVIDER_IDS).includes(provider))) {
    throw invalid(`--account: unknown provider ${JSON.stringify(provider)} (one of ${PROVIDER_IDS.join(", ")})`);
  }
  const kinds = /** @type {Record<string, 'api_key' | 'oauth_token' | 'cli_login'>} */ ({
    "": "api_key",
    key: "api_key",
    "api-key": "api_key",
    oauth: "oauth_token",
    "oauth-token": "oauth_token",
    login: "cli_login",
  });
  let kind = kinds[kindText];
  if (!kind) throw invalid(`--account ${head}: kind must be api-key, oauth or login`);
  if (source === "login") kind = "cli_login";
  if (kind !== "cli_login" && !source) throw invalid(`--account ${head} needs =<env:VAR|file:path|@file|->`);
  return { provider, kind, source: kind === "cli_login" ? null : source };
}

/**
 * Builds the init input from flags (reading secrets the safe way), without prompting.
 * @param {CommandContext} ctx
 */
async function inputFromFlags(ctx) {
  const { opts, io, out } = ctx;
  let file = null;
  if (opts.config) file = await readInitFile(resolve(io.cwd, opts.config));
  /** @type {InitInput} */
  const input = {
    file,
    projects: (opts.project ?? []).map((/** @type {string} */ value) => parseProjectArg(value, io.cwd)),
    people: (opts.person ?? []).map(parsePersonArg),
    accounts: [],
    channels: [],
    installAgents: parseAgentList(opts.installAgents ?? file?.init.installAgents ?? []),
    agentMethod: opts.agentMethod,
    service: opts.service ?? file?.init.service ?? "none",
    force: Boolean(opts.force),
  };
  if (opts.home) input.home = resolve(io.cwd, opts.home);
  if (opts.listen) input.listen = opts.listen;
  if (opts.store === "sqlite") input.store = { driver: "sqlite", url: null };
  else if (opts.store) {
    if (!/^(postgres(ql)?:\/\/|env:|file:)/.test(opts.store)) {
      throw invalid("--store takes sqlite or a postgres:// URL (env:NAME / file:/path also work)");
    }
    input.store = { driver: "postgres", url: opts.store };
  }
  if (opts.cluster) input.cluster = opts.cluster;
  if (opts.nodeName) input.nodeName = opts.nodeName;
  if (opts.labels) input.labels = opts.labels;
  if (opts.capacity !== undefined) input.capacity = opts.capacity;
  if (opts.join) {
    if (opts.token === undefined) throw invalid("--join needs --token <node token> (-, @file or env:NAME)");
    const token = await readSecret({
      io,
      out,
      flag: "--token",
      value: opts.token,
      label: "node token from the primary",
    });
    input.join = { url: opts.join, token, insecure: Boolean(opts.insecure) };
    input.cluster = "satellite";
  } else if (opts.token !== undefined) {
    throw invalid("--token is only used with --join");
  }
  if (opts.orchestrator) input.orchestrator = opts.orchestrator;
  if (opts.swarm) input.swarm = opts.swarm;
  if (opts.maxJobs !== undefined) input.maxJobs = opts.maxJobs;
  if (opts.name) input.name = opts.name;
  if (opts.publicUrl) input.publicUrl = opts.publicUrl;
  if (opts.owner) input.people.push({ name: opts.owner, roles: ["owner"] });

  for (const spec of (opts.account ?? []).map(parseAccountArg)) {
    let secret;
    if (spec.kind !== "cli_login") {
      secret = await readSecret({
        io,
        out,
        flag: `--account ${spec.provider}`,
        value: /** @type {string} */ (spec.source),
      });
    }
    input.accounts.push({
      provider: spec.provider,
      label: "default",
      authKind: spec.kind,
      ...(secret ? { secret } : {}),
    });
  }

  /** @type {Record<string, string>} */
  const groups = {};
  for (const value of opts.group ?? []) {
    const eq = value.indexOf("=");
    const platform = eq === -1 ? "*" : value.slice(0, eq);
    if (platform !== "*" && !(/** @type {readonly string[]} */ (PLATFORMS).includes(platform))) {
      throw invalid(`--group ${value}: unknown platform ${platform}`);
    }
    groups[platform] = eq === -1 ? value : value.slice(eq + 1);
  }
  /**
   * @param {ChannelInput['platform']} platform
   * @param {Record<string, string>} secrets
   */
  const addChannel = (platform, secrets) =>
    input.channels.push({ id: platform, platform, secrets, group: groups[platform] ?? groups["*"] ?? null });
  if (opts.whatsapp) addChannel("whatsapp", {});
  for (const [platform, flag, value] of /** @type {const} */ ([
    ["telegram", "--telegram-token", opts.telegramToken],
    ["discord", "--discord-token", opts.discordToken],
  ])) {
    if (value === undefined) continue;
    const botToken = await readSecret({ io, out, flag, value });
    addChannel(platform, { botToken });
  }
  if (opts.slackBotToken !== undefined || opts.slackAppToken !== undefined) {
    if (opts.slackBotToken === undefined || opts.slackAppToken === undefined) {
      throw invalid("Slack needs both --slack-bot-token and --slack-app-token (Socket Mode)");
    }
    const botToken = await readSecret({ io, out, flag: "--slack-bot-token", value: opts.slackBotToken });
    const appToken = await readSecret({ io, out, flag: "--slack-app-token", value: opts.slackAppToken });
    addChannel("slack", { botToken, appToken });
  }
  return input;
}

/**
 * Fills whatever the flags left open by asking, with sensible defaults. Flags always win over questions.
 * @param {CommandContext} ctx
 * @param {InitInput} input
 */
async function promptMissing(ctx, input) {
  const { prompt } = ctx;
  prompt.intro("Vespiary setup");
  if (!input.home) {
    const home = await prompt.text({
      message: "Data directory",
      initialValue: resolveHome(ctx.io.env),
      validate: (value) => (value && isAbsolute(value) ? undefined : "an absolute path"),
    });
    input.home = home;
  }
  if (!input.force && existsSync(initConfigFile(input.home, ctx.io.env))) {
    const overwrite = await prompt.confirm({
      message: `${input.home} is already set up. Answer the setup questions again and overwrite what they cover?`,
      initialValue: false,
    });
    if (!overwrite) return;
    input.force = true;
  }
  if (!input.cluster) {
    const cluster = await prompt.select({
      message: "How does this node run?",
      options: [
        { value: "standalone", label: "Standalone", hint: "one machine, sqlite" },
        { value: "satellite", label: "Satellite worker", hint: "joins a primary over HTTPS" },
        { value: "member", label: "Cluster member", hint: "shared PostgreSQL, orchestrator failover" },
      ],
      initialValue: "standalone",
    });
    input.cluster = /** @type {"standalone" | "satellite" | "member"} */ (cluster);
  }
  if (input.cluster === "satellite" && !input.join) {
    const url = await prompt.text({
      message: "Primary URL",
      placeholder: "https://vespiary.example.com",
      validate: urlCheck,
    });
    const token = await prompt.password({ message: "Node token (vespiary tokens create --role node on the primary)" });
    input.join = { url, token, insecure: false };
  }
  if (input.cluster === "member" && !input.store) {
    const url = await prompt.text({
      message: "PostgreSQL URL (env:NAME keeps the password out of config.yaml)",
      placeholder: "env:VESPIARY_STORE_URL",
      validate: (value) =>
        value && /^(postgres(ql)?:\/\/|env:|file:)/.test(value) ? undefined : "postgres://..., env:NAME or file:/path",
    });
    input.store = { driver: "postgres", url };
  }
  if (!input.listen) {
    const listen = await prompt.text({
      message: "Listen address (keep loopback and put HTTPS in front for remote access)",
      initialValue: "127.0.0.1:7700",
      validate: (value) => {
        try {
          parseListen(value ?? "");
          return undefined;
        } catch (error) {
          return /** @type {Error} */ (error).message;
        }
      },
    });
    input.listen = parseListen(listen);
  }
  if (input.cluster === "satellite") return;

  if (!input.publicUrl) {
    const publicUrl = await prompt.text({
      message: "Public dashboard URL (optional, e.g. https://vespiary.example.com; empty for localhost only)",
      validate: (value) => (!value ? undefined : urlCheck(value)),
    });
    if (publicUrl) input.publicUrl = publicUrl;
  }
  const providerOptions = PROVIDER_IDS.map((id) => ({ value: id }));
  if (!input.orchestrator) {
    const provider = await prompt.select({
      message: "Orchestrator agent",
      options: providerOptions,
      initialValue: "claude",
    });
    const model = await prompt.text({ message: "Orchestrator model (empty = the CLI's default)" });
    input.orchestrator = { provider, model: model || null };
  }
  if (!input.swarm) {
    const provider = await prompt.select({
      message: "Swarm (worker) agent",
      options: providerOptions,
      initialValue: "codex",
    });
    const model = await prompt.text({ message: "Swarm model (empty = the CLI's default)" });
    input.swarm = { provider, model: model || null };
  }
  if (input.maxJobs === undefined) {
    const maxJobs = await prompt.text({
      message: "Concurrent jobs on this node",
      initialValue: "3",
      validate: (value) => (/^\d+$/.test(value ?? "") && Number(value) <= 256 ? undefined : "0-256"),
    });
    input.maxJobs = Number(maxJobs);
  }
  if (!input.people.some((person) => /** @type {string[]} */ (person.roles).includes("owner"))) {
    const name = await prompt.text({ message: "Your name (the owner)", initialValue: userInfo().username });
    input.people.push({ name, roles: ["owner"] });
  }
  if (input.projects.length === 0) {
    for (;;) {
      const spec = await prompt.text({
        message: "Add a project as name=<git-url|path>[@branch] (empty to continue)",
        validate: (value) => {
          if (!value) return undefined;
          try {
            parseProjectArg(value, ctx.io.cwd);
            return undefined;
          } catch (error) {
            return /** @type {Error} */ (error).message;
          }
        },
      });
      if (!spec) break;
      input.projects.push(parseProjectArg(spec, ctx.io.cwd));
    }
  }
  if (input.accounts.length === 0) {
    const used = [...new Set([input.orchestrator?.provider, input.swarm?.provider].filter(Boolean))];
    for (const provider of /** @type {string[]} */ (used)) {
      const kind = await prompt.select({
        message: `${provider} credentials`,
        options: [
          { value: "cli_login", label: "Use the CLI's own login on this machine" },
          { value: "api_key", label: "API key" },
          { value: "oauth_token", label: "OAuth token" },
          { value: "skip", label: "Later (vespiary accounts add)" },
        ],
        initialValue: "cli_login",
      });
      if (kind === "skip") continue;
      let secret;
      if (kind !== "cli_login") {
        secret = await prompt.password({ message: `${provider} ${kind === "api_key" ? "API key" : "OAuth token"}` });
      }
      input.accounts.push({ provider, label: "default", authKind: kind, ...(secret ? { secret } : {}) });
    }
  }
  if (input.channels.length === 0) {
    const platforms = await prompt.multiselect({
      message: "Chat platforms (space to select, enter to continue)",
      options: PLATFORMS.map((platform) => ({ value: platform })),
      required: false,
    });
    for (const platform of platforms) {
      /** @type {Record<string, string>} */
      const secrets = {};
      for (const { key, label } of PLATFORM_SECRETS[platform]) secrets[key] = await prompt.password({ message: label });
      input.channels.push({ id: platform, platform, secrets, group: null });
    }
  }
  if (input.installAgents.length === 0) {
    /** @type {string[]} */
    const missing = [];
    for (const name of AGENT_NAMES) {
      const found = await which(AGENTS[name].binary, ctx.io.env);
      if (!found) missing.push(name);
    }
    if (missing.length > 0) {
      const wanted = [input.orchestrator?.provider, input.swarm?.provider];
      const chosen = await prompt.multiselect({
        message: "Install agent CLIs now (official npm packages, no sudo)",
        options: missing.map((name) => ({
          value: name,
          label: AGENTS[/** @type {keyof typeof AGENTS} */ (name)].label,
        })),
        initialValues: missing.filter((name) => wanted.includes(/** @type {any} */ (name))),
        required: false,
      });
      input.installAgents = parseAgentList(chosen);
    }
  }
  if (input.service === "none") {
    const systemctl = await which("systemctl", ctx.io.env);
    if (systemctl) {
      const service = await prompt.select({
        message: "Run Vespiary as a service?",
        options: [
          { value: "systemd-user", label: "systemd user service", hint: "no root needed" },
          ...(process.getuid?.() === 0 ? [{ value: "systemd-system", label: "systemd system service" }] : []),
          { value: "none", label: "No, I start it myself" },
        ],
        initialValue: "systemd-user",
      });
      input.service = /** @type {typeof SERVICE_KINDS[number]} */ (service);
    }
  }
}

/** @param {string | undefined} value */
function urlCheck(value) {
  try {
    const url = new URL(value ?? "");
    return url.protocol === "https:" || url.protocol === "http:" ? undefined : "http(s):// only";
  } catch {
    return "not a URL";
  }
}

/**
 * @param {CommandContext} ctx
 * @param {InitReport} report
 */
function printReport(ctx, report) {
  const { out } = ctx;
  for (const warning of report.warnings) out.warn(warning);
  out.success(`config ${report.config}: ${report.configFile}`);
  if (report.masterKey.created) {
    out.warn(`created a new master key at ${report.masterKey.file}: back it up, secrets are unreadable without it`);
  }
  if (report.migrations.length) out.success(`store migrated (${report.migrations.join(", ")})`);
  const seeded = Object.entries(report.seeded)
    .filter(([, names]) => names.length)
    .map(([kind, names]) => `${kind}: ${names.join(", ")}`);
  if (seeded.length) out.success(`seeded ${seeded.join("; ")}`);
  if (report.settings.length) out.success(`settings: ${report.settings.join(", ")}`);
  for (const agent of report.agents) {
    if (agent.ok) out.success(`${agent.agent} ${agent.version ?? ""} at ${agent.binary}`);
    else out.error(`${agent.agent} install failed: ${agent.error}`);
  }
  if (report.service) {
    out.success(`systemd ${report.service.scope} unit ${report.service.file}: ${report.service.path}`);
    if (report.service.systemctl && !report.service.systemctl.ok) {
      out.warn(`systemctl failed: ${report.service.systemctl.detail}`);
    }
  }
  out.line();
  if (report.mode !== "satellite") {
    out.line(`Dashboard: ${out.style("bold", report.dashboardUrl)}`);
    if (report.setupCode) {
      out.line(
        `Setup code: ${out.style("bold", report.setupCode.code)} ${out.style("dim", `(expires ${formatTime(report.setupCode.expiresAt)})`)}`,
      );
    } else if (report.setupCompleted) {
      const vespiary = `${homePrefix(report.home, ctx.io.env)}vespiary`;
      out.line(out.style("dim", `Dashboard setup is complete; add passkeys with \`${vespiary} auth invite\`.`));
    }
  }
  if (report.next.length) {
    out.line();
    out.line("Next:");
    for (const step of report.next) out.line(`  - ${step}`);
  }
}

/**
 * @param {Io} io
 * @param {Command} program
 */
export function registerInitCommand(io, program) {
  const command = program
    .command("init")
    .description("bootstrap (or re-apply) this node: config, master key, store, settings, agents, service")
    .option("--config <file>", "init file: bootstrap config YAML (+ seed:, + optional init: mapping)")
    .option("--non-interactive", "never prompt (also when stdin is not a terminal)")
    .option("--home <dir>", "data directory (default: $VESPIARY_HOME or ~/.local/share/vespiary)")
    .option("--listen <[host:]port>", "API address (default 127.0.0.1:7700)", parseListen)
    .option("--name <name>", "instance name")
    .option("--public-url <url>", "public dashboard URL (sets dashboard origin and passkey rpId)")
    .option("--orchestrator <provider[:model]>", "orchestrator agent", parseProviderSpec)
    .option("--swarm <provider[:model]>", "worker agent", parseProviderSpec)
    .option("--max-jobs <n>", "concurrent jobs on this node", intArg({ min: 0, max: 256 }))
    .option("--project <name=source[@branch]>", "project: git URL or local path (repeatable)", collect)
    .option(
      "--person <name:role[,role]>",
      `person with roles, required: ${PERSON_ROLES.join(", ")} (repeatable)`,
      collect,
    )
    .option("--owner <name>", "shortcut for --person <name>:owner")
    .option(
      "--account <provider[:kind]=source>",
      "account; source env:VAR, file:path, @file or - (repeatable)",
      collect,
    )
    .option("--whatsapp", "add a WhatsApp channel (pair later with `vespiary messaging pair whatsapp`)")
    .option("--telegram-token <value>", "add a Telegram channel: bot token as -, @file or env:NAME")
    .option("--discord-token <value>", "add a Discord channel: bot token as -, @file or env:NAME")
    .option("--slack-bot-token <value>", "add a Slack channel: bot token (xoxb-) as -, @file or env:NAME")
    .option("--slack-app-token <value>", "Slack app-level token (xapp-, Socket Mode) as -, @file or env:NAME")
    .option("--group <[platform=]id>", "group/channel id for the new channels (repeatable)", collect)
    .option("--store <sqlite|postgres-url>", "store: sqlite (default) or postgres://... (env:NAME works)")
    .option("--cluster <mode>", "standalone|member|satellite", choice(["standalone", "member", "satellite"], "cluster"))
    .option("--node-name <name>", "this node's name (default: hostname)")
    .option("--labels <labels>", "node labels for job placement", list)
    .option("--capacity <n>", "node job capacity override", intArg({ min: 0, max: 256 }))
    .option("--join <url>", "join a primary as a satellite")
    .option("--token <value>", "node token for --join: -, @file or env:NAME")
    .option("--insecure", "allow --join over plain http to a non-loopback primary")
    .option("--install-agents <agents>", `install agent CLIs: ${AGENT_NAMES.join(",")} (name@version pins)`, list)
    .option("--agent-method <method>", "npm (default) or native installers", choice(["npm", "native"], "method"))
    .option("--service <kind>", "systemd|systemd-user|systemd-system|none", (value) =>
      value === "systemd"
        ? process.getuid?.() === 0
          ? "systemd-system"
          : "systemd-user"
        : choice(SERVICE_KINDS, "service")(value),
    )
    .option("--force", "overwrite existing projects, people, accounts and init-file settings with the given values")
    .option("--json", "print a JSON report");
  examples(command, [
    "vespiary init",
    "vespiary init --non-interactive --owner 'Ana' --swarm codex --project web=https://github.com/org/web.git@main",
    "vespiary init --config init.yaml",
    "vespiary init --join https://vespiary.example.com --token env:VESPIARY_NODE_TOKEN",
  ]);

  bind(io, command, async (ctx) => {
    const input = await inputFromFlags(ctx);
    const nonInteractive =
      ctx.opts.nonInteractive || input.file?.init.nonInteractive || !ctx.interactive || ctx.opts.json;
    if (!nonInteractive) await promptMissing(ctx, input);
    const report = await runInit(input, {
      env: ctx.io.env,
      onStep: (text) => {
        if (!ctx.opts.json && !nonInteractive) ctx.prompt.info(text);
      },
    });
    if (!nonInteractive) ctx.prompt.outro("done");
    ctx.out.result(report, (data) => printReport(ctx, data));
  });
}
