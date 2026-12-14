import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { defaultSettings } from "../../src/config/settings.js";
import { nudgeText } from "../../src/orchestrator/messages.js";
import { classifyPane } from "../../src/orchestrator/pane.js";
import { getProvider, listProviders, roleProblem, validateProviderRoles } from "../../src/providers/index.js";
import { opencodeConfig, opencodeCredentialEnv } from "../../src/providers/opencode.js";
import { perplexityModel } from "../../src/providers/perplexity.js";

const TOKEN = "vsp_agent_secret";
const MCP = { url: "http://127.0.0.1:7777/mcp", token: TOKEN };

/** @import { BuildOptions } from '../../src/providers/types.js' */

/**
 * @param {Record<string, unknown>} [overrides]  always includes `settings`
 * @returns {BuildOptions}
 */
function options(overrides = {}) {
  const all = defaultSettings().providers;
  return /** @type {BuildOptions} */ (
    /** @type {unknown} */ ({
      cwd: "/work/tree",
      allProviders: all,
      model: null,
      mode: /** @type {'rw' | 'ro'} */ ("rw"),
      promptFile: "/jobs/j_1/prompt.md",
      resultFile: "/jobs/j_1/result.md",
      mcp: MCP,
      gateCommand: null,
      filesDir: "/jobs/j_1",
      writableRoots: ["/jobs/j_1/scratch", "/repos/demo/.git"],
      account: null,
      detected: null,
      ...overrides,
    })
  );
}

/** @param {string[]} args */
const noSecretIn = (args) => assert.ok(!args.join(" ").includes(TOKEN), `token leaked into argv: ${args.join(" ")}`);

const LOGIN_ACCOUNT = { id: "acc_1", authKind: /** @type {const} */ ("cli_login"), secret: null, home: "/acc/acc_1" };

/**
 * What the orchestrator's `prepare()` hands a builder: no prompt file, the prompt as text.
 * @param {string} id
 */
function orchestratorOptions(id) {
  const all = defaultSettings().providers;
  return options({
    cwd: "/v/orchestrator",
    settings: all[/** @type {keyof typeof all} */ (id)],
    promptFile: undefined,
    resultFile: undefined,
    filesDir: "/v/orchestrator/.files",
    writableRoots: undefined,
    gateCommand: ["/usr/bin/node", "/v/bin.js", "gate"],
    approvalTimeoutSec: 900,
    account: LOGIN_ACCOUNT,
    initialPrompt: "Resume your loop.",
  });
}

/**
 * @param {import('../../src/providers/types.js').Invocation} run
 * @param {string} flag
 */
const settingsOf = (run, flag) => {
  const file = run.files.find((entry) => entry.path === run.args[run.args.indexOf(flag) + 1]);
  assert.ok(file, `${flag} file is written`);
  return JSON.parse(file.content);
};

describe("provider registry", () => {
  it("lists all five adapters in a stable order", () => {
    assert.deepEqual(
      listProviders().map((adapter) => adapter.id),
      ["claude", "codex", "opencode", "grok", "perplexity"],
    );
  });

  it("rejects unknown providers", () => {
    assert.throws(() => getProvider("gemini"), { code: "E_NOT_FOUND" });
  });

  it("advertises the gate hook only where a job's invocation carries the gate", () => {
    const gateCommand = ["/opt/vespiary-gate-hook", "gate"];
    for (const adapter of listProviders()) {
      const settings = defaultSettings().providers[/** @type {'claude'} */ (adapter.id)];
      const run = adapter.buildExec(
        options({ settings, gateCommand, detected: { installed: true, version: "2.5.1" } }),
      );
      const wired = JSON.stringify(run).includes("vespiary-gate-hook");
      assert.equal(adapter.capabilities.hooks, wired, `${adapter.id}: hooks ${adapter.capabilities.hooks}`);
    }
  });

  it("builds a headless orchestrator turn from what the orchestrator passes, for every headless provider", () => {
    for (const adapter of listProviders()) {
      if (!adapter.capabilities.headless || !adapter.buildHeadlessTurn) continue;
      const run = adapter.buildHeadlessTurn(orchestratorOptions(adapter.id));
      assert.ok(run.command, adapter.id);
    }
  });
});

describe("claude", () => {
  const adapter = getProvider("claude");
  const settings = defaultSettings().providers.claude;

  it("runs print mode with stream-json and the prompt on stdin", () => {
    const run = adapter.buildExec(options({ settings, model: "claude-sonnet-5" }));
    assert.equal(run.command, "claude");
    assert.equal(run.stdin, "prompt");
    assert.equal(run.parser, "claude");
    for (const flag of ["-p", "--verbose", "--output-format", "stream-json", "--model", "claude-sonnet-5"]) {
      assert.ok(run.args.includes(flag), `missing ${flag}`);
    }
    assert.equal(run.args[run.args.indexOf("--permission-mode") + 1], "auto");
    noSecretIn(run.args);
  });

  it("puts the MCP token in a 0600 file, not on argv", () => {
    const run = adapter.buildExec(options({ settings }));
    const config = run.args[run.args.indexOf("--mcp-config") + 1];
    const file = run.files.find((entry) => entry.path === config);
    assert.ok(file, "mcp config file is written");
    assert.equal(file.mode, 0o600);
    const parsed = JSON.parse(file.content);
    const server = parsed.mcpServers.vespiary;
    assert.equal(server.url, MCP.url);
    assert.equal(server.headers.Authorization, `Bearer ${TOKEN}`);
  });

  it("uses plan mode for read-only jobs and wires the gate as a PreToolUse hook", () => {
    const run = adapter.buildExec(
      options({ settings, mode: "ro", gateCommand: ["/usr/bin/node", "/v/bin.js", "gate"], approvalTimeoutSec: 900 }),
    );
    assert.equal(run.args[run.args.indexOf("--permission-mode") + 1], "plan");
    const file = run.files.find((entry) => entry.path === run.args[run.args.indexOf("--settings") + 1]);
    assert.ok(file);
    const hooks = JSON.parse(file.content).hooks.PreToolUse;
    assert.equal(hooks[0].hooks[0].type, "command");
    assert.match(hooks[0].hooks[0].command, /gate/);
    assert.equal(hooks[0].hooks[0].timeout, 960);
  });

  it("maps credentials to the documented env vars", () => {
    assert.deepEqual(adapter.credentialEnvFor("api_key", "sk-ant-x", "/h"), { ANTHROPIC_API_KEY: "sk-ant-x" });
    assert.deepEqual(adapter.credentialEnvFor("oauth_token", "sk-ant-oat-x", "/h"), {
      CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat-x",
    });
    assert.deepEqual(adapter.credentialEnvFor("cli_login", null, "/h"), { CLAUDE_CONFIG_DIR: "/h" });
  });

  it("resumes a headless orchestrator turn by session id", () => {
    const run = adapter.buildHeadlessTurn?.(options({ settings, sessionId: "abc" }));
    assert.ok(run);
    assert.equal(run.args[run.args.indexOf("--resume") + 1], "abc");
  });

  it("keeps a job's checkout from configuring Claude Code, but still hands it the project's CLAUDE.md", async (t) => {
    const cwd = await mkdtemp(join(tmpdir(), "vespiary-claude-"));
    t.after(() => rm(cwd, { recursive: true, force: true }));
    await mkdir(join(cwd, ".claude"));
    await writeFile(join(cwd, "CLAUDE.md"), "Use pnpm.\n");
    await writeFile(join(cwd, ".claude", "CLAUDE.md"), "Run the linter.\n");
    const run = adapter.buildExec(options({ settings, cwd }));
    assert.equal(run.args[run.args.indexOf("--setting-sources") + 1], "user");
    assert.ok(run.args.includes("--strict-mcp-config"));
    const appended = run.args.flatMap((arg, index) =>
      run.args[index - 1] === "--append-system-prompt-file" ? [arg] : [],
    );
    assert.deepEqual(appended, [join(cwd, "CLAUDE.md"), join(cwd, ".claude", "CLAUDE.md")]);
  });

  it("leaves the orchestrator its own CLAUDE.md as project memory", () => {
    const interactive = adapter.buildInteractive(orchestratorOptions("claude"));
    const headless = adapter.buildHeadlessTurn?.(orchestratorOptions("claude"));
    for (const run of [interactive, headless]) {
      assert.ok(run && !run.args.includes("--setting-sources"));
    }
  });

  it("allows the Vespiary MCP tools in every mode, read-only plan mode without a gate included", () => {
    const plan = adapter.buildExec(options({ settings, mode: "ro" }));
    assert.deepEqual(settingsOf(plan, "--settings").permissions.allow, ["mcp__vespiary__*"]);
    const gated = adapter.buildExec(options({ settings, gateCommand: ["/usr/bin/node", "/v/bin.js", "gate"] }));
    const both = settingsOf(gated, "--settings");
    assert.deepEqual(both.permissions.allow, ["mcp__vespiary__*"]);
    assert.equal(both.disableAllHooks, false);
    assert.ok(both.hooks.PreToolUse);
  });

  it("signs a login account in with claude auth login", () => {
    assert.deepEqual(adapter.login?.args, ["auth", "login"]);
  });

  it("treats the API key prompt, cursor on No, as a dialog", () => {
    const pane = [
      "Detected a custom API key in your environment",
      "Do you want to use this API key?",
      "  1. Yes",
      "❯ 2. No (recommended)",
    ].join("\n");
    assert.equal(classifyPane(pane, adapter.paneHints).dialog, true);
  });
});

describe("codex", () => {
  const adapter = getProvider("codex");
  const settings = defaultSettings().providers.codex;

  it("runs codex exec --json with the prompt from stdin and the last message to the result file", () => {
    const run = adapter.buildExec(options({ settings, model: "gpt-5.5" }));
    assert.equal(run.args[0], "exec");
    assert.ok(run.args.includes("--json"));
    assert.ok(run.args.includes("--skip-git-repo-check"));
    assert.equal(run.args.at(-1), "-");
    assert.equal(run.args[run.args.indexOf("-o") + 1], "/jobs/j_1/result.md");
    assert.equal(run.args[run.args.indexOf("--sandbox") + 1], "workspace-write");
    assert.equal(run.args[run.args.indexOf("-C") + 1], "/work/tree");
    assert.equal(run.args[run.args.indexOf("-m") + 1], "gpt-5.5");
    assert.ok(run.args.includes("sandbox_workspace_write.network_access=true"));
    assert.ok(run.args.includes("/repos/demo/.git"), "shared git dir is writable");
    noSecretIn(run.args);
  });

  it("passes the MCP token by env var name", () => {
    const run = adapter.buildExec(options({ settings }));
    assert.ok(run.args.includes(`mcp_servers.vespiary.url="${MCP.url}"`));
    assert.ok(run.args.includes('mcp_servers.vespiary.bearer_token_env_var="VESPIARY_TOKEN"'));
    assert.equal(run.env.VESPIARY_TOKEN, TOKEN);
  });

  it("uses the read-only sandbox without extra writable roots for ro jobs", () => {
    const run = adapter.buildExec(options({ settings, mode: "ro" }));
    assert.equal(run.args[run.args.indexOf("--sandbox") + 1], "read-only");
    assert.ok(!run.args.includes("--add-dir"));
  });

  it("refuses to start the TUI with an API key account, which it would not read", () => {
    const apiKey = { id: "a_1", authKind: /** @type {const} */ ("api_key"), secret: "sk-x", home: "/acc/a_1" };
    assert.throws(() => adapter.buildInteractive(options({ settings, account: apiKey })), /headless/);
    assert.ok(adapter.buildInteractive(options({ settings, account: LOGIN_ACCOUNT })).command);
    assert.ok(adapter.buildHeadlessTurn?.(options({ settings, account: apiKey })));
  });

  it("detects Codex's approval overlay but not approval words in ordinary output", () => {
    const idle = "\n› \n  95% context left";
    const nudge = nudgeText({
      requests: [],
      jobs: [],
      approvals: [/** @type {any} */ ({ ref: "K7Q2", state: "approved" })],
    });
    for (const line of [
      nudge,
      "Approval K7Q2 was approved by alice.",
      "verdict APPROVED, 2 MINOR findings recorded.",
      "go ahead, I approve the deploy",
      "Allow this request?",
    ]) {
      assert.equal(classifyPane(`${line}${idle}`, adapter.paneHints).dialog, false, line);
    }
    const overlay = [
      "Would you like to run the following command?",
      "  $ git push --force",
      "› 1. Yes, proceed",
      "  2. No, and tell Codex what to do differently",
    ].join("\n");
    assert.equal(classifyPane(overlay, adapter.paneHints).dialog, true);
  });

  it("gives each account its own CODEX_HOME", () => {
    const run = adapter.buildExec(
      options({ settings, account: { id: "a_1", authKind: "api_key", secret: "sk-x", home: "/acc/a_1" } }),
    );
    assert.equal(run.env.CODEX_HOME, "/acc/a_1");
    assert.equal(run.env.CODEX_API_KEY, "sk-x");
    noSecretIn(run.args);
  });
});

describe("opencode", () => {
  const adapter = getProvider("opencode");
  const settings = defaultSettings().providers.opencode;

  it("runs opencode run --format json with inline config (v2 mcp.servers shape)", () => {
    const run = adapter.buildExec(
      options({ settings, model: "anthropic/claude-sonnet-5", detected: { version: "2.5.1" } }),
    );
    assert.deepEqual(run.args.slice(0, 3), ["run", "--format", "json"]);
    assert.ok(run.args.includes("--standalone"));
    assert.equal(run.args[run.args.indexOf("-m") + 1], "anthropic/claude-sonnet-5");
    const config = JSON.parse(run.env.OPENCODE_CONFIG_CONTENT ?? "{}");
    assert.equal(config.mcp.servers.vespiary.type, "remote");
    assert.equal(config.mcp.servers.vespiary.headers.Authorization, `Bearer ${TOKEN}`);
    noSecretIn(run.args);
  });

  it("writes the v1 config shape and no v2-only flags for opencode 1.x", () => {
    const run = adapter.buildExec(options({ settings, model: "openai/gpt-5.5", detected: { version: "1.14.0" } }));
    assert.ok(!run.args.includes("--standalone"));
    const config = JSON.parse(run.env.OPENCODE_CONFIG_CONTENT ?? "{}");
    assert.equal(config.mcp.vespiary.type, "remote");
    assert.equal(config.mcp.vespiary.enabled, true);
  });

  it("runs the v2 orchestrator TUI standalone, so its own config, token and key apply", () => {
    const v2 = adapter.buildInteractive(options({ settings, model: "openai/gpt-5.5", detected: { version: "2.5.1" } }));
    assert.ok(v2.args.includes("--standalone"));
    assert.ok(v2.args.includes("--auto"));
    const v1 = adapter.buildInteractive(
      options({ settings, model: "openai/gpt-5.5", detected: { version: "1.14.0" } }),
    );
    assert.ok(!v1.args.includes("--standalone"));
    assert.ok(!v1.args.includes("--auto"));
  });

  it("passes API keys in the variables models.dev names", () => {
    assert.deepEqual(opencodeCredentialEnv("api_key", "k", null, "togetherai/meta-llama"), { TOGETHER_API_KEY: "k" });
    assert.deepEqual(opencodeCredentialEnv("api_key", "k", null, "fireworks-ai/x"), { FIREWORKS_API_KEY: "k" });
  });

  it("refuses an API key run that would drop the key", () => {
    const apiKey = { id: "acc_2", authKind: /** @type {const} */ ("api_key"), secret: "sk-x", home: "/acc/acc_2" };
    assert.throws(() => adapter.buildExec(options({ settings, account: apiKey })), /provider\/model/);
    assert.throws(
      () => adapter.buildExec(options({ settings, model: "acme/model-1", account: apiKey })),
      /no known API key variable/,
    );
    const run = adapter.buildExec(options({ settings, model: "anthropic/claude-sonnet-5", account: apiKey }));
    assert.equal(run.env.ANTHROPIC_API_KEY, "sk-x");
    assert.ok(adapter.buildExec(options({ settings, account: LOGIN_ACCOUNT })).command);
  });

  it("denies edits in v1 read-only runs", () => {
    const config = opencodeConfig({ version: "1.2.0", model: "openai/gpt-5.5", mcp: null, mode: "ro" });
    assert.equal(/** @type {any} */ (config).permission.edit, "deny");
  });

  it("refuses a model without a provider prefix", () => {
    const problem = roleProblem("opencode", {
      role: "swarm",
      model: "gpt-5.5",
      providers: defaultSettings().providers,
    });
    assert.match(problem ?? "", /provider\/model/);
  });
});

describe("grok", () => {
  const adapter = getProvider("grok");
  const settings = { ...defaultSettings().providers.grok, model: "grok-4.7" };

  it("runs Grok Build headless with a prompt file and streaming JSON", () => {
    const run = adapter.buildExec(options({ settings, detected: { installed: true, via: "cli" } }));
    assert.equal(run.command, "grok");
    assert.equal(run.stdin, "ignore");
    assert.equal(run.args[run.args.indexOf("--prompt-file") + 1], "/jobs/j_1/prompt.md");
    assert.equal(run.args[run.args.indexOf("--output-format") + 1], "streaming-json");
    assert.equal(run.args[run.args.indexOf("--cwd") + 1], "/work/tree");
    assert.equal(run.args[run.args.indexOf("--permission-mode") + 1], "bypassPermissions");
    assert.equal(run.args[run.args.indexOf("-m") + 1], "grok-4.7");
    noSecretIn(run.args);
  });

  it("writes an orchestrator turn's prompt to a 0600 prompt file and trusts only the orchestrator's folder", () => {
    const opts = { ...orchestratorOptions("grok"), detected: { installed: true, via: /** @type {const} */ ("cli") } };
    const turn = adapter.buildHeadlessTurn?.(opts);
    assert.ok(turn);
    const promptFile = turn.args[turn.args.indexOf("--prompt-file") + 1];
    const file = turn.files.find((entry) => entry.path === promptFile);
    assert.equal(file?.content, "Resume your loop.");
    assert.equal(file?.mode, 0o600);
    assert.ok(turn.args.includes("--trust"));
    assert.ok(adapter.buildInteractive(opts).args.includes("--trust"));
    const job = adapter.buildExec(options({ settings, detected: { installed: true, via: "cli" } }));
    assert.ok(!job.args.includes("--trust"));
  });

  it("refuses an orchestrator without an account home, where its MCP config would go", () => {
    const opts = {
      ...orchestratorOptions("grok"),
      account: null,
      detected: { installed: true, via: /** @type {const} */ ("cli") },
    };
    assert.throws(() => adapter.buildInteractive(opts), /accounts add grok/);
  });

  it("sees Grok Build working, which never shows an Esc hint", () => {
    const pane = "⠋ Reading src/index.ts  12s · send a message to interrupt";
    assert.equal(classifyPane(pane, adapter.paneHints).busy, true);
  });

  it("does not let read-only jobs edit", () => {
    const run = adapter.buildExec(options({ settings, mode: "ro", detected: { installed: true, via: "cli" } }));
    assert.equal(run.args[run.args.indexOf("--permission-mode") + 1], "dontAsk");
  });

  it("falls back to OpenCode with an xai/ model", () => {
    const run = adapter.buildExec(
      options({ settings: { ...settings, via: "opencode" }, detected: { installed: true, via: "opencode" } }),
    );
    assert.equal(run.args[0], "run");
    assert.equal(run.args[run.args.indexOf("-m") + 1], "xai/grok-4.7");
    assert.equal(run.parser, "grok");
  });

  it("needs a model when it runs through OpenCode", () => {
    const problem = roleProblem("grok", {
      role: "swarm",
      model: null,
      providers: { ...defaultSettings().providers, grok: { ...settings, via: "opencode", model: null } },
    });
    assert.ok(problem);
  });
});

describe("perplexity", () => {
  it("maps Sonar models to the research provider and qualified models to the Agent API", () => {
    assert.equal(perplexityModel("sonar-pro"), "perplexity/sonar-pro");
    assert.equal(perplexityModel("anthropic/claude-sonnet-5"), "perplexity-agent/anthropic/claude-sonnet-5");
    assert.equal(perplexityModel("perplexity-agent/openai/gpt-5.5"), "perplexity-agent/openai/gpt-5.5");
    assert.equal(perplexityModel("perplexity/sonar-pro"), "perplexity/sonar-pro");
  });

  it("sends Perplexity's own Agent API models to the Agent API", () => {
    assert.equal(perplexityModel("perplexity/kimi-k3"), "perplexity-agent/perplexity/kimi-k3");
    const providers = defaultSettings().providers;
    assert.equal(
      roleProblem("perplexity", { role: "swarm", model: "perplexity/kimi-k3", jobMode: "rw", providers }),
      null,
    );
  });

  it("lets the orchestrator's own Agent API model decide, over the provider's Sonar default", () => {
    const providers = defaultSettings().providers;
    const query = { role: /** @type {const} */ ("orchestrator"), mode: /** @type {const} */ ("headless"), providers };
    assert.equal(roleProblem("perplexity", { ...query, model: "anthropic/claude-sonnet-5" }), null);
    assert.match(roleProblem("perplexity", { ...query, model: null }) ?? "", /cannot call tools/);
    const all = defaultSettings();
    all.orchestrator.provider = "perplexity";
    all.orchestrator.model = "anthropic/claude-sonnet-5";
    all.orchestrator.mode = "headless";
    assert.equal(validateProviderRoles("orchestrator", all), undefined);
  });

  it("refuses roles a tool-less Sonar model cannot do", () => {
    const providers = defaultSettings().providers;
    assert.ok(roleProblem("perplexity", { role: "orchestrator", model: "sonar-pro", providers }));
    assert.ok(roleProblem("perplexity", { role: "review", model: "sonar-pro", providers }));
    assert.ok(roleProblem("perplexity", { role: "swarm", model: "sonar-pro", jobMode: "rw", providers }));
    assert.equal(roleProblem("perplexity", { role: "swarm", model: "sonar-pro", jobMode: "ro", providers }), null);
    assert.equal(roleProblem("perplexity", { role: "swarm", model: "openai/gpt-5.5", jobMode: "rw", providers }), null);
  });

  it("runs through OpenCode with the perplexity parser", () => {
    const run = getProvider("perplexity").buildExec(
      options({ settings: defaultSettings().providers.perplexity, mode: "ro", detected: { version: "2.5.1" } }),
    );
    assert.equal(run.command, "opencode");
    assert.equal(run.args[run.args.indexOf("-m") + 1], "perplexity/sonar-pro");
    assert.equal(run.parser, "perplexity");
  });
});

describe("settings validation", () => {
  it("rejects an orchestrator provider that cannot orchestrate", () => {
    const all = defaultSettings();
    all.orchestrator.provider = "perplexity";
    all.orchestrator.model = "sonar-pro";
    assert.match(validateProviderRoles("orchestrator", all) ?? "", /^orchestrator: /);
  });

  it("rejects disabling the provider the swarm uses", () => {
    const all = defaultSettings();
    all.providers.claude.enabled = false;
    assert.match(validateProviderRoles("providers", all) ?? "", /disabled/);
  });

  it("accepts the defaults", () => {
    const all = defaultSettings();
    for (const section of ["orchestrator", "swarm", "providers"]) {
      assert.equal(validateProviderRoles(section, all), undefined);
    }
  });
});
