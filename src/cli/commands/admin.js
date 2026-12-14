import { resolve } from "node:path";

import { InvalidArgumentError } from "commander";

import { PLATFORMS, PROVIDER_IDS } from "../../config/settings.js";
import { invalid, isVespiaryError } from "../../core/errors.js";
import { PERSON_ROLES } from "../../services/people.js";
import { TOKEN_ROLES } from "../../services/tokens.js";
import { USAGE_GROUPS } from "../../services/usage.js";
import { bind, choice, clientOptions, enc, examples, intArg, list } from "../context.js";
import { readSecret } from "../input.js";
import { formatTime } from "../io.js";
import { CliExit } from "../prompts.js";
import { parseBoolean, parseDurationSec } from "../values.js";
import { sampleColumns, usageColumns } from "./work.js";

/** @import { Command } from 'commander' */
/** @import { Io } from '../io.js' */
/** @import { CommandContext } from '../context.js' */
/** @import { Client } from '../client.js' */

const PERSON_NAME = "the person's name";
const NODE_ID = "node id (see vespiary nodes ls)";

/**
 * @param {CommandContext} ctx
 * @param {{ command: string, note: string | null }} login
 */
function printLogin(ctx, login) {
  ctx.out.line("Sign it in as the daemon's user on every node that runs its jobs:");
  ctx.out.line(`  ${login.command}`);
  if (login.note) ctx.out.line(ctx.out.style("dim", `  (${login.note})`));
  ctx.out.line(ctx.out.style("dim", "Then check it with `vespiary accounts test`."));
}

/**
 * `acc_...` ids, or `provider/label` for readability.
 * @param {Client} client
 * @param {string} ref
 * @returns {Promise<string>}
 */
async function accountId(client, ref) {
  if (!ref.includes("/")) return ref;
  const [provider, ...rest] = ref.split("/");
  const label = rest.join("/");
  const body = await client.get("/accounts", { provider });
  const match = body.accounts.find((/** @type {any} */ account) => account.label === label);
  if (!match) throw invalid(`no ${provider} account labelled ${JSON.stringify(label)}`);
  return match.id;
}

/**
 * Exactly one credential kind for an account, asking on a terminal when none was given.
 * @param {CommandContext} ctx
 * @param {string} provider
 * @returns {Promise<{ authKind: 'api_key' | 'oauth_token' | 'cli_login', secret?: string }>}
 */
async function accountCredential(ctx, provider) {
  const given = [ctx.opts.apiKey, ctx.opts.oauthToken, ctx.opts.cliLogin].filter((value) => value !== undefined);
  if (given.length > 1) throw invalid("use only one of --api-key, --oauth-token and --cli-login");
  let kind = ctx.opts.apiKey !== undefined ? "api_key" : ctx.opts.oauthToken !== undefined ? "oauth_token" : null;
  if (ctx.opts.cliLogin) return { authKind: "cli_login" };
  if (!kind) {
    if (!ctx.interactive) throw invalid("give --api-key -, --oauth-token - or --cli-login");
    kind = await ctx.prompt.select({
      message: `How does this ${provider} account authenticate?`,
      options: [
        { value: "api_key", label: "API key" },
        { value: "oauth_token", label: "OAuth token", hint: "e.g. `claude setup-token`" },
        { value: "cli_login", label: "CLI login on this machine", hint: "e.g. `codex login`" },
      ],
    });
    if (kind === "cli_login") return { authKind: "cli_login" };
  }
  const flag = kind === "api_key" ? "--api-key" : "--oauth-token";
  const value = kind === "api_key" ? ctx.opts.apiKey : ctx.opts.oauthToken;
  const secret = await readSecret({
    io: ctx.io,
    out: ctx.out,
    flag,
    value: value ?? true,
    label: `${provider} ${kind}`,
  });
  return { authKind: /** @type {'api_key' | 'oauth_token'} */ (kind), secret };
}

/**
 * @param {Io} io
 * @param {Command} program
 */
export function registerAccountCommands(io, program) {
  const accounts = program.command("accounts").description("provider credentials the swarm and orchestrator use");

  bind(
    io,
    clientOptions(
      accounts
        .command("ls")
        .alias("list")
        .option("--provider <id>", "only this provider", choice(PROVIDER_IDS, "provider"))
        .description("list accounts"),
    ),
    async (ctx) => {
      const client = await ctx.client();
      const body = await client.get("/accounts", { provider: ctx.opts.provider });
      ctx.out.result(body, (data) =>
        ctx.out.table(
          data.accounts,
          [
            { key: "id" },
            { key: "provider" },
            { key: "label" },
            { key: "authKind", label: "auth" },
            { key: "secret", get: (row) => (row.secret?.set ? `set (${row.secret.fingerprint})` : "-") },
            { key: "enabled", get: (row) => (row.enabled ? "yes" : "no") },
            { key: "weight", align: "right" },
            { key: "lastUsed", label: "last used", get: (row) => formatTime(row.lastUsedAt) },
            { key: "lastError", label: "last error", max: 40 },
          ],
          { empty: "no accounts" },
        ),
      );
    },
  );

  bind(
    io,
    clientOptions(
      examples(
        accounts
          .command("add")
          .argument("<provider>", PROVIDER_IDS.join("|"), choice(PROVIDER_IDS, "provider"))
          .option("--label <label>", "name to tell accounts apart", "default")
          .option("--api-key [value]", "API key: - (stdin, or a hidden prompt), @file or env:NAME")
          .option("--oauth-token [value]", "OAuth token: - (stdin, or a hidden prompt), @file or env:NAME")
          .option("--cli-login", "use the CLI's own login state on this machine")
          .option("--weight <n>", "share of jobs relative to other accounts", intArg({ min: 1, max: 1000 }))
          .option("--disabled", "add it disabled")
          .description("add a provider account"),
        [
          "vespiary accounts add claude --cli-login",
          "vespiary accounts add codex --api-key env:OPENAI_API_KEY",
          "claude setup-token | vespiary accounts add claude --label team --oauth-token -",
        ],
      ),
    ),
    async (ctx, provider) => {
      const credential = await accountCredential(ctx, provider);
      const client = await ctx.client();
      const account = await client.post("/accounts", {
        provider,
        label: ctx.opts.label,
        ...credential,
        enabled: !ctx.opts.disabled,
        ...(ctx.opts.weight ? { weight: ctx.opts.weight } : {}),
      });
      if (account.authKind !== "cli_login") {
        ctx.out.result(account, () => ctx.out.success(`added ${account.provider}/${account.label} (${account.id})`));
        return;
      }
      // A daemon without the providers module has no login route; the account is added all the same.
      const login = await client.get(`/accounts/${enc(account.id)}/login`).catch((error) => {
        if (isVespiaryError(error) && error.code === "E_NOT_FOUND") return null;
        throw error;
      });
      ctx.out.result({ ...account, login }, () => {
        ctx.out.success(`added ${account.provider}/${account.label} (${account.id})`);
        if (login) printLogin(ctx, login);
      });
    },
  );

  bind(
    io,
    clientOptions(
      accounts
        .command("login")
        .argument("<account>", "id or provider/label")
        .description("the command that signs a CLI-login account in on a node"),
    ),
    async (ctx, ref) => {
      const client = await ctx.client();
      const id = await accountId(client, ref);
      const login = await client.get(`/accounts/${enc(id)}/login`);
      ctx.out.result(login, (data) => printLogin(ctx, data));
    },
  );

  bind(
    io,
    clientOptions(
      accounts
        .command("update")
        .argument("<account>", "id or provider/label")
        .option("--label <label>", "new label")
        .option("--api-key [value]", "replace the API key: -, @file or env:NAME")
        .option("--oauth-token [value]", "replace the OAuth token: -, @file or env:NAME")
        .option("--weight <n>", "share of jobs", intArg({ min: 1, max: 1000 }))
        .option("--limits <json>", "provider limits as JSON")
        .description("change an account (label, credential, weight, limits)"),
    ),
    async (ctx, ref) => {
      const client = await ctx.client();
      const id = await accountId(client, ref);
      /** @type {Record<string, unknown>} */
      const patch = {};
      if (ctx.opts.label) patch.label = ctx.opts.label;
      if (ctx.opts.weight) patch.weight = ctx.opts.weight;
      if (ctx.opts.limits) {
        try {
          patch.limits = JSON.parse(ctx.opts.limits);
        } catch {
          throw invalid("--limits must be JSON");
        }
      }
      const secretFlag =
        ctx.opts.apiKey !== undefined ? "--api-key" : ctx.opts.oauthToken !== undefined ? "--oauth-token" : null;
      if (secretFlag) {
        const value = ctx.opts.apiKey ?? ctx.opts.oauthToken;
        patch.secret = await readSecret({ io: ctx.io, out: ctx.out, flag: secretFlag, value });
      }
      if (Object.keys(patch).length === 0) throw invalid("nothing to change");
      const account = await client.patch(`/accounts/${enc(id)}`, patch);
      ctx.out.result(account, () => ctx.out.success(`updated ${account.provider}/${account.label}`));
    },
  );

  for (const [name, enabled] of /** @type {const} */ ([
    ["enable", true],
    ["disable", false],
  ])) {
    bind(
      io,
      clientOptions(
        accounts.command(name).argument("<account>", "id or provider/label").description(`${name} an account`),
      ),
      async (ctx, ref) => {
        const client = await ctx.client();
        const id = await accountId(client, ref);
        const account = await client.patch(`/accounts/${enc(id)}`, { enabled });
        ctx.out.result(account, () => ctx.out.success(`${account.provider}/${account.label} ${name}d`));
      },
    );
  }

  bind(
    io,
    clientOptions(
      accounts
        .command("rm")
        .alias("remove")
        .argument("<account>", "id or provider/label")
        .description("delete an account and its secret"),
      {
        yes: true,
      },
    ),
    async (ctx, ref) => {
      const client = await ctx.client();
      const id = await accountId(client, ref);
      await ctx.confirm(`Delete account ${ref}?`);
      await client.delete(`/accounts/${enc(id)}`);
      ctx.out.result({ id, deleted: true }, () => ctx.out.success(`deleted ${ref}`));
    },
  );

  bind(
    io,
    clientOptions(
      accounts
        .command("test")
        .argument("<account>", "id or provider/label")
        .description("check that the credential works"),
    ),
    async (ctx, ref) => {
      const client = await ctx.client();
      const id = await accountId(client, ref);
      const result = await client.post(`/accounts/${enc(id)}/test`);
      ctx.out.result(result, (data) => {
        if (data.ok) ctx.out.success(`${ref} works${data.detail ? `: ${data.detail}` : ""}`);
        else ctx.out.error(`${ref} failed${data.detail ? `: ${data.detail}` : ""}`);
      });
      if (!result.ok) throw new CliExit(1);
    },
  );
}

const PROJECT_KEYS = /** @type {Record<string, string>} */ ({
  source: "source",
  branch: "defaultBranch",
  defaultBranch: "defaultBranch",
  setup: "setupCommand",
  setupCommand: "setupCommand",
  push: "pushBranches",
  pushBranches: "pushBranches",
  labels: "labels",
  providerOverrides: "providerOverrides",
});

/**
 * @param {string} key
 * @param {string} raw
 */
function projectValue(key, raw) {
  if (key === "pushBranches") return parseBoolean(raw);
  if (key === "labels") {
    return raw
      .split(",")
      .map((label) => label.trim())
      .filter(Boolean);
  }
  if (key === "providerOverrides") {
    try {
      return JSON.parse(raw);
    } catch {
      throw invalid("providerOverrides must be JSON");
    }
  }
  if ((key === "defaultBranch" || key === "setupCommand") && (raw === "" || raw === "null")) return null;
  return raw;
}

/**
 * @param {Io} io
 * @param {Command} program
 */
export function registerProjectCommands(io, program) {
  const projects = program.command("projects").description("repositories and folders the swarm works on");

  bind(io, clientOptions(projects.command("ls").alias("list").description("list projects")), async (ctx) => {
    const client = await ctx.client();
    const body = await client.get("/projects");
    ctx.out.result(body, (data) =>
      ctx.out.table(
        data.projects,
        [
          { key: "name" },
          { key: "sourceKind", label: "kind" },
          { key: "source", max: 60 },
          { key: "defaultBranch", label: "branch" },
          { key: "pushBranches", label: "push", get: (row) => (row.pushBranches ? "yes" : "no") },
          { key: "labels" },
        ],
        { empty: "no projects" },
      ),
    );
  });

  bind(
    io,
    clientOptions(projects.command("show").argument("<name>", "project name").description("show a project")),
    async (ctx, name) => {
      const client = await ctx.client();
      const project = await client.get(`/projects/${enc(name)}`);
      ctx.out.result(project);
    },
  );

  bind(
    io,
    clientOptions(
      projects
        .command("add")
        .argument("<name>", "lower-case name (letters, digits, . - _)")
        .option("--git <url>", "git URL (https, ssh, git@host:org/repo)")
        .option("--path <dir>", "a local folder (git repo or not)")
        .option("--branch <name>", "default base branch")
        .option("--push", "push job branches to the remote")
        .option("--no-push", "keep job branches local")
        .option("--setup <command>", "command run in each new worktree (e.g. npm ci)")
        .option("--label <labels>", "node labels jobs of this project need", list)
        .description("register a project"),
    ),
    async (ctx, name) => {
      if (Boolean(ctx.opts.git) === Boolean(ctx.opts.path)) {
        throw invalid("give exactly one of --git <url> or --path <dir>");
      }
      const client = await ctx.client();
      const project = await client.post("/projects", {
        name,
        sourceKind: ctx.opts.git ? "git" : "path",
        source: ctx.opts.git ?? resolve(ctx.io.cwd, ctx.opts.path),
        ...(ctx.opts.branch ? { defaultBranch: ctx.opts.branch } : {}),
        ...(ctx.opts.push === undefined ? {} : { pushBranches: ctx.opts.push }),
        ...(ctx.opts.setup ? { setupCommand: ctx.opts.setup } : {}),
        ...(ctx.opts.label ? { labels: ctx.opts.label } : {}),
      });
      ctx.out.result(project, () => ctx.out.success(`added project ${project.name} (${project.source})`));
    },
  );

  bind(
    io,
    clientOptions(
      projects
        .command("set")
        .argument("<name>", "project name")
        .argument("<key>", Object.keys(PROJECT_KEYS).join("|"))
        .argument("<value>", "booleans on/off, labels a,b, providerOverrides JSON, null clears")
        .description("change one project field"),
    ),
    async (ctx, name, keyArg, raw) => {
      const key = PROJECT_KEYS[keyArg];
      if (!key) throw invalid(`unknown project key ${keyArg} (one of ${Object.keys(PROJECT_KEYS).join(", ")})`);
      const client = await ctx.client();
      const project = await client.patch(`/projects/${enc(name)}`, { [key]: projectValue(key, raw) });
      ctx.out.result(project, () => ctx.out.success(`${project.name}.${key} updated`));
    },
  );

  bind(
    io,
    clientOptions(
      projects.command("rm").alias("remove").argument("<name>", "project name").description("unregister a project"),
      {
        yes: true,
      },
    ),
    async (ctx, name) => {
      await ctx.confirm(`Remove project ${name}? (clones and worktrees are left on disk for the janitor)`);
      const client = await ctx.client();
      await client.delete(`/projects/${enc(name)}`);
      ctx.out.result({ name, deleted: true }, () => ctx.out.success(`removed ${name}`));
    },
  );
}

/**
 * `whatsapp:+4915...` → [platform, id].
 * @param {string} value
 * @param {[string, string][] | undefined} previous
 * @returns {[string, string][]}
 */
function identityArg(value, previous) {
  const colon = value.indexOf(":");
  const platform = value.slice(0, colon);
  if (colon === -1 || !(/** @type {readonly string[]} */ (PLATFORMS).includes(platform))) {
    throw new InvalidArgumentError(`expected <platform>:<id> with platform ${PLATFORMS.join("|")}`);
  }
  return [...(previous ?? []), [platform, value.slice(colon + 1)]];
}

/**
 * @param {string[]} roles
 */
function checkRoles(roles) {
  for (const role of roles) choice(PERSON_ROLES, "role")(role);
  return roles;
}

/**
 * @param {Io} io
 * @param {Command} program
 */
export function registerPeopleCommands(io, program) {
  const people = program.command("people").description("humans, their roles and chat identities");

  bind(io, clientOptions(people.command("ls").alias("list").description("list people")), async (ctx) => {
    const client = await ctx.client();
    const body = await client.get("/people");
    ctx.out.result(body, (data) =>
      ctx.out.table(
        data.people,
        [
          { key: "name" },
          { key: "roles" },
          {
            key: "identities",
            get: (row) =>
              Object.entries(row.identities)
                .flatMap(([platform, ids]) => /** @type {string[]} */ (ids).map((id) => `${platform}:${id}`))
                .join(" "),
          },
          { key: "preferDm", label: "dm", get: (row) => (row.preferDm ? "yes" : "no") },
          { key: "id" },
        ],
        { empty: "no people" },
      ),
    );
  });

  bind(
    io,
    clientOptions(people.command("show").argument("<name>", PERSON_NAME).description("show a person")),
    async (ctx, name) => {
      const client = await ctx.client();
      const person = await client.get(`/people/${enc(name)}`);
      ctx.out.result(person);
    },
  );

  bind(
    io,
    clientOptions(
      people
        .command("add")
        .argument("<name>", PERSON_NAME)
        .requiredOption("--role <roles>", `${PERSON_ROLES.join("|")} (comma-separated or repeated)`, list)
        .option("--identity <platform:id>", "chat identity, e.g. telegram:123456 (repeatable)", identityArg)
        .option("--prefer-dm", "send questions as direct messages")
        .description("add a person"),
    ),
    async (ctx, name) => {
      /** @type {Record<string, string[]>} */
      const identities = {};
      for (const [platform, id] of ctx.opts.identity ?? []) (identities[platform] ??= []).push(id);
      const client = await ctx.client();
      const person = await client.post("/people", {
        name,
        roles: checkRoles(ctx.opts.role),
        identities,
        preferDm: Boolean(ctx.opts.preferDm),
      });
      ctx.out.result(person, () => ctx.out.success(`added ${person.name} (${person.roles.join(", ")})`));
    },
  );

  bind(
    io,
    clientOptions(
      people
        .command("set")
        .argument("<name>", PERSON_NAME)
        .argument("<key>", "name|roles|preferDm")
        .argument("<value>", "the new name, roles a,b or on/off")
        .description("change a person's name, roles (a,b) or DM preference (on/off)"),
    ),
    async (ctx, name, key, raw) => {
      /** @type {Record<string, unknown>} */
      let patch;
      if (key === "name") patch = { name: raw };
      else if (key === "roles") patch = { roles: checkRoles(list(raw, [])) };
      else if (key === "preferDm" || key === "prefer-dm") patch = { preferDm: parseBoolean(raw) };
      else throw invalid("key must be name, roles or preferDm");
      const client = await ctx.client();
      const person = await client.patch(`/people/${enc(name)}`, patch);
      ctx.out.result(person, () => ctx.out.success(`${person.name} updated`));
    },
  );

  bind(
    io,
    clientOptions(
      people
        .command("link")
        .argument("<name>", PERSON_NAME)
        .argument("<platform>", PLATFORMS.join("|"), choice(PLATFORMS, "platform"))
        .argument("<id>", "the person's id on that platform (phone JID, user id, ...)")
        .description("attach a chat identity to a person"),
    ),
    async (ctx, name, platform, id) => {
      const client = await ctx.client();
      const person = await client.post(`/people/${enc(name)}/identities`, { platform, id });
      ctx.out.result(person, () => ctx.out.success(`${person.name} linked to ${platform}:${id}`));
    },
  );

  bind(
    io,
    clientOptions(
      people
        .command("unlink")
        .argument("<name>", PERSON_NAME)
        .argument("<platform>", PLATFORMS.join("|"), choice(PLATFORMS, "platform"))
        .argument("<id>", "the identity to remove (see vespiary people show)")
        .description("remove a chat identity"),
    ),
    async (ctx, name, platform, id) => {
      const client = await ctx.client();
      const person = await client.delete(`/people/${enc(name)}/identities/${enc(platform)}/${enc(id)}`);
      ctx.out.result(person ?? { name, platform, id }, () =>
        ctx.out.success(`${name} unlinked from ${platform}:${id}`),
      );
    },
  );

  bind(
    io,
    clientOptions(
      people
        .command("link-code")
        .argument("<name>", PERSON_NAME)
        .option("--ttl <duration>", "validity, e.g. 15m (default) or 2h", parseDurationSec)
        .description("one-time code the person sends as /link <code> from a chat to prove an identity"),
    ),
    async (ctx, name) => {
      const client = await ctx.client();
      const code = await client.post(`/people/${enc(name)}/link-code`, ctx.opts.ttl ? { ttlSec: ctx.opts.ttl } : {});
      ctx.out.result(code, (data) => {
        ctx.out.line(
          `Send this from the chat app (group or DM with the bot): ${ctx.out.style("bold", `/link ${data.code}`)}`,
        );
        ctx.out.line(ctx.out.style("dim", `expires ${formatTime(data.expiresAt)}`));
      });
    },
  );

  bind(
    io,
    clientOptions(people.command("rm").alias("remove").argument("<name>", PERSON_NAME).description("remove a person"), {
      yes: true,
    }),
    async (ctx, name) => {
      await ctx.confirm(`Remove ${name}?`);
      const client = await ctx.client();
      await client.delete(`/people/${enc(name)}`);
      ctx.out.result({ name, deleted: true }, () => ctx.out.success(`removed ${name}`));
    },
  );
}

/**
 * `GET /cluster/status` (health, leader) when the cluster module serves it, else the plain node registry.
 * @param {Client} client
 */
async function clusterStatus(client) {
  try {
    const status = await client.get("/cluster/status");
    return status;
  } catch (error) {
    if (!(isVespiaryError(error) && error.code === "E_NOT_FOUND")) throw error;
    const body = await client.get("/nodes");
    return { nodes: body.nodes };
  }
}

/**
 * @param {Io} io
 * @param {Command} program
 */
export function registerNodeCommands(io, program) {
  const nodes = program.command("nodes").description("cluster nodes");

  bind(
    io,
    clientOptions(nodes.command("ls").alias("list").description("list nodes with health and the leader")),
    async (ctx) => {
      const client = await ctx.client();
      const status = await clusterStatus(client);
      ctx.out.result(status, (data) =>
        ctx.out.table(data.nodes, [
          { key: "id" },
          { key: "name" },
          { key: "role" },
          { key: "health" },
          { key: "leader", get: (row) => (row.leader ? "*" : "") },
          { key: "running", align: "right" },
          { key: "capacity", align: "right" },
          { key: "draining", get: (row) => (row.draining ? "yes" : "no") },
          { key: "version" },
          { key: "lastSeen", label: "last seen", get: (row) => formatTime(row.lastSeenAt) },
          { key: "labels" },
        ]),
      );
    },
  );

  bind(
    io,
    clientOptions(
      nodes
        .command("samples")
        .argument("<id>", NODE_ID)
        .option("--limit <n>", "most recent samples", intArg({ min: 1, max: 10_000 }))
        .description("a node's CPU, memory and data disk over time"),
    ),
    async (ctx, id) => {
      const client = await ctx.client();
      const body = await client.get(`/nodes/${enc(id)}/samples`, { limit: ctx.opts.limit });
      ctx.out.result(body, (data) => ctx.out.table(data.samples, sampleColumns(), { empty: "no samples yet" }));
    },
  );

  bind(
    io,
    clientOptions(nodes.command("show").argument("<id>", NODE_ID).description("show a node and its latest stats")),
    async (ctx, id) => {
      const client = await ctx.client();
      const node = await client.get(`/nodes/${enc(id)}`);
      ctx.out.result(node);
    },
  );

  for (const [name, description] of /** @type {const} */ ([
    ["drain", "stop leasing new jobs on a node (running ones finish)"],
    ["undrain", "let a node lease jobs again"],
  ])) {
    bind(io, clientOptions(nodes.command(name).argument("<id>", NODE_ID).description(description)), async (ctx, id) => {
      const client = await ctx.client();
      const node = await client.post(`/nodes/${enc(id)}/${name}`);
      ctx.out.result(node, () =>
        ctx.out.success(`${node.name ?? id} ${node.draining ? "draining" : "accepting jobs"}`),
      );
    });
  }

  bind(
    io,
    clientOptions(nodes.command("rm").alias("remove").argument("<id>", NODE_ID).description("forget a node"), {
      yes: true,
    }),
    async (ctx, id) => {
      await ctx.confirm(`Remove node ${id} from the registry?`);
      const client = await ctx.client();
      await client.delete(`/nodes/${enc(id)}`);
      ctx.out.result({ id, deleted: true }, () => ctx.out.success(`removed ${id}`));
    },
  );
}

/**
 * @param {Io} io
 * @param {Command} program
 */
export function registerTokenCommands(io, program) {
  const tokens = program.command("tokens").description("API tokens for remote CLIs, MCP clients and satellites");

  bind(
    io,
    clientOptions(
      tokens.command("ls").alias("list").option("--all", "include revoked and expired").description("list tokens"),
    ),
    async (ctx) => {
      const client = await ctx.client();
      const body = await client.get("/tokens", { all: ctx.opts.all });
      ctx.out.result(body, (data) =>
        ctx.out.table(
          data.tokens,
          [
            { key: "id" },
            { key: "label" },
            { key: "role" },
            { key: "scope" },
            { key: "created", get: (row) => formatTime(row.createdAt) },
            { key: "lastUsed", label: "last used", get: (row) => formatTime(row.lastUsedAt) },
            { key: "expires", get: (row) => (row.expiresAt ? formatTime(row.expiresAt) : "never") },
            { key: "revoked", get: (row) => (row.revoked ? "yes" : "") },
          ],
          { empty: "no tokens" },
        ),
      );
    },
  );

  bind(
    io,
    clientOptions(
      tokens
        .command("create")
        .requiredOption("--role <role>", TOKEN_ROLES.join("|"), choice(TOKEN_ROLES, "role"))
        .option("--label <label>", "what it is for")
        .option("--ttl <duration>", "expiry such as 30d (default: never)", parseDurationSec)
        .option("--scope <scope>", "optional scope, e.g. job:<id>")
        .description("create a token (shown once)"),
    ),
    async (ctx) => {
      const client = await ctx.client();
      const created = await client.post("/tokens", {
        label: ctx.opts.label ?? `${ctx.opts.role} token`,
        role: ctx.opts.role,
        ...(ctx.opts.ttl ? { ttlSec: ctx.opts.ttl } : {}),
        ...(ctx.opts.scope ? { scope: ctx.opts.scope } : {}),
      });
      ctx.out.result(created, (data) => {
        ctx.out.line(data.token);
        ctx.io.stderr.write(
          `${ctx.out.style("dim", `token ${data.id} (${data.role}); it is not shown again`, ctx.io.stderr)}\n`,
        );
      });
    },
  );

  bind(
    io,
    clientOptions(
      tokens.command("revoke").argument("<id>", "token id (see vespiary tokens ls)").description("revoke a token"),
    ),
    async (ctx, id) => {
      const client = await ctx.client();
      await client.delete(`/tokens/${enc(id)}`);
      ctx.out.result({ id, revoked: true }, () => ctx.out.success(`revoked ${id}`));
    },
  );
}

/**
 * @param {Io} io
 * @param {Command} program
 */
export function registerAuthCommands(io, program) {
  const auth = program.command("auth").description("dashboard passkeys, invites and sessions");

  bind(io, clientOptions(auth.command("passkeys").description("list registered passkeys")), async (ctx) => {
    const client = await ctx.client();
    const body = await client.get("/auth/passkeys");
    ctx.out.result(body, (data) =>
      ctx.out.table(
        data.passkeys,
        [
          { key: "id", max: 24 },
          { key: "label" },
          { key: "created", get: (row) => formatTime(row.createdAt) },
          { key: "lastUsed", label: "last used", get: (row) => formatTime(row.lastUsedAt) },
          { key: "transports" },
        ],
        { empty: "no passkeys yet: run `vespiary setup-code` and open the dashboard" },
      ),
    );
  });

  bind(
    io,
    clientOptions(
      auth.command("revoke").argument("<id>", "passkey id").description("delete a passkey and its sessions"),
      { yes: true },
    ),
    async (ctx, id) => {
      await ctx.confirm(`Delete passkey ${id}? Its sessions end too.`);
      const client = await ctx.client();
      await client.delete(`/auth/passkeys/${enc(id)}`);
      ctx.out.result({ id, revoked: true }, () => ctx.out.success(`revoked passkey ${id}`));
    },
  );

  bind(
    io,
    clientOptions(
      auth
        .command("invite")
        .option("--label <label>", "who or which device the passkey is for", "invited")
        .option("--ttl <duration>", "validity, 1h to 30d (default 24h)", parseDurationSec)
        .description("one-time link to register another passkey"),
    ),
    async (ctx) => {
      const client = await ctx.client();
      const invite = await client.post("/auth/invites", {
        label: ctx.opts.label,
        ...(ctx.opts.ttl ? { ttlHours: Math.max(1, Math.ceil(ctx.opts.ttl / 3600)) } : {}),
      });
      ctx.out.result(invite, (data) => {
        ctx.out.line(data.url ?? `invite code: ${data.code}`);
        ctx.out.line(ctx.out.style("dim", `for ${data.label}, expires ${formatTime(data.expiresAt)}; usable once`));
      });
    },
  );

  bind(io, clientOptions(auth.command("sessions").description("list dashboard sessions")), async (ctx) => {
    const client = await ctx.client();
    const body = await client.get("/auth/sessions");
    ctx.out.result(body, (data) =>
      ctx.out.table(
        data.sessions,
        [
          { key: "id", max: 16 },
          { key: "label", label: "passkey" },
          { key: "ip" },
          { key: "userAgent", label: "browser", max: 40 },
          { key: "lastSeen", label: "last seen", get: (row) => formatTime(row.lastSeenAt) },
          { key: "expires", get: (row) => formatTime(row.expiresAt) },
        ],
        { empty: "no sessions" },
      ),
    );
  });

  bind(
    io,
    clientOptions(
      auth
        .command("logout")
        .argument("<session-id>", "id from `auth sessions`")
        .description("end one dashboard session"),
    ),
    async (ctx, id) => {
      const client = await ctx.client();
      await client.delete(`/auth/sessions/${enc(id)}`);
      ctx.out.result({ id, revoked: true }, () => ctx.out.success("session ended"));
    },
  );

  bind(io, clientOptions(auth.command("invites").description("open passkey invites")), async (ctx) => {
    const client = await ctx.client();
    const body = await client.get("/auth/invites");
    ctx.out.result(body, (data) =>
      ctx.out.table(
        data.invites,
        [{ key: "idHash", label: "id" }, { key: "label" }, { key: "expires", get: (row) => formatTime(row.expiresAt) }],
        { empty: "no open invites" },
      ),
    );
  });

  bind(
    io,
    clientOptions(
      auth
        .command("uninvite")
        .argument("<id>", "invite id from `auth invites`")
        .description("withdraw an open passkey invite"),
    ),
    async (ctx, id) => {
      const client = await ctx.client();
      const result = await client.delete(`/auth/invites/${enc(id)}`);
      ctx.out.result(result, () => ctx.out.success("invite withdrawn"));
    },
  );

  bind(
    io,
    clientOptions(auth.command("logout-all").description("end every dashboard session"), { yes: true }),
    async (ctx) => {
      await ctx.confirm("End every dashboard session?");
      const client = await ctx.client();
      const result = await client.post("/auth/sessions/revoke-all");
      ctx.out.result(result, (data) => ctx.out.success(`ended ${data.revoked ?? "all"} session(s)`));
    },
  );
}

/**
 * @param {Io} io
 * @param {Command} program
 */
export function registerSecretCommands(io, program) {
  const secrets = program.command("secrets").description("encrypted secrets referenced as secret:<id> (never shown)");

  bind(
    io,
    clientOptions(secrets.command("ls").alias("list").description("list secrets (metadata and fingerprint)")),
    async (ctx) => {
      const client = await ctx.client();
      const body = await client.get("/secrets");
      ctx.out.result(body, (data) =>
        ctx.out.table(
          data.secrets,
          [
            { key: "ref" },
            { key: "kind" },
            { key: "label", max: 40 },
            { key: "fingerprint" },
            { key: "updated", get: (row) => formatTime(row.updatedAt) },
          ],
          { empty: "no secrets" },
        ),
      );
    },
  );

  bind(
    io,
    clientOptions(
      secrets
        .command("add")
        .argument("[value]", "- (stdin or hidden prompt, default), @file or env:NAME")
        .option("--label <label>", "what it is")
        .option("--kind <kind>", "free-form category", "manual")
        .description("store a secret; prints its secret:<id> ref for use in settings"),
    ),
    async (ctx, valueArg) => {
      const value = await readSecret({ io: ctx.io, out: ctx.out, flag: "value", value: valueArg ?? true });
      const client = await ctx.client();
      const meta = await client.post("/secrets", {
        value,
        kind: ctx.opts.kind,
        ...(ctx.opts.label ? { label: ctx.opts.label } : {}),
      });
      ctx.out.result(meta, () => ctx.out.line(meta.ref));
    },
  );

  bind(
    io,
    clientOptions(
      secrets
        .command("rotate")
        .argument("<id>", "id or secret:<id>")
        .argument("[value]", "-, @file or env:NAME")
        .description("replace a secret's value"),
    ),
    async (ctx, id, valueArg) => {
      const value = await readSecret({ io: ctx.io, out: ctx.out, flag: "value", value: valueArg ?? true });
      const client = await ctx.client();
      const meta = await client.put(`/secrets/${enc(id.replace(/^secret:/, ""))}`, { value });
      ctx.out.result(meta, () => ctx.out.success(`rotated ${meta.ref} (${meta.fingerprint})`));
    },
  );

  bind(
    io,
    clientOptions(
      secrets
        .command("rm")
        .alias("remove")
        .argument("<id>", "secret id or secret:<id> ref")
        .description("delete a secret"),
      { yes: true },
    ),
    async (ctx, id) => {
      await ctx.confirm(`Delete ${id}? Settings still referring to it stop working.`);
      const client = await ctx.client();
      await client.delete(`/secrets/${enc(id.replace(/^secret:/, ""))}`);
      ctx.out.result({ id, deleted: true }, () => ctx.out.success(`deleted ${id}`));
    },
  );
}

/**
 * @param {Io} io
 * @param {Command} program
 */
export function registerReportCommands(io, program) {
  bind(
    io,
    clientOptions(
      program
        .command("usage")
        .option("--by <group>", USAGE_GROUPS.join("|"), choice(USAGE_GROUPS, "group"), "provider")
        .option("--since <when>", "ms, ISO date or a duration like 24h, 7d (default 30d)")
        .option("--until <when>", "ms, ISO date or a duration")
        .description("token usage and cost"),
    ),
    async (ctx) => {
      const client = await ctx.client();
      const body = await client.get("/usage", { by: ctx.opts.by, since: ctx.opts.since, until: ctx.opts.until });
      ctx.out.result(body, (data) => {
        ctx.out.table(data.rows, usageColumns(), { empty: "no usage recorded" });
        if (data.rows.length === 0) return;
        ctx.out.line();
        ctx.out.table([{ ...data.totals, key: "total" }], usageColumns());
      });
    },
  );

  bind(
    io,
    clientOptions(
      program
        .command("audit")
        .option("--limit <n>", "how many (default 50)", intArg({ min: 1, max: 1000 }))
        .option("--action <action>", "only this action, e.g. settings.update")
        .option("--actor <actor>", "only this actor")
        .option("--before <id>", "page: entries older than this id")
        .description("the audit log of admin actions"),
    ),
    async (ctx) => {
      const client = await ctx.client();
      const body = await client.get("/audit", {
        limit: ctx.opts.limit ?? 50,
        action: ctx.opts.action,
        actor: ctx.opts.actor,
        before: ctx.opts.before,
      });
      ctx.out.result(body, (data) =>
        ctx.out.table(
          data.entries,
          [
            { key: "at", get: (row) => formatTime(row.at) },
            { key: "actor" },
            { key: "via" },
            { key: "action" },
            { key: "target" },
            { key: "data", max: 60 },
          ],
          { empty: "no entries" },
        ),
      );
    },
  );
}
