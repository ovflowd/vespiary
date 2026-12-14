import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { createDetector, createModule, getProvider } from "../../src/providers/index.js";
import { accountHome, createAccountTester } from "../../src/providers/testers.js";
import { startTestDaemon } from "../helpers/daemon.js";

const FAKE_AGENT = new URL("../helpers/fake-agent.js", import.meta.url).pathname;

/** @param {Partial<import('../../src/services/accounts.js').Account>} fields */
const account = (fields) =>
  /** @type {import('../../src/services/accounts.js').Account} */ ({ id: "acc_1", ...fields });

/** @param {number} status */
const fakeFetch = (status) => {
  /** @type {{ url: string, headers: Record<string, string> }[]} */
  const calls = [];
  /** @type {typeof fetch} */
  const fn = async (url, init) => {
    calls.push({ url: String(url), headers: /** @type {Record<string, string>} */ (init?.headers) });
    return new Response("{}", { status });
  };
  return { fn, calls };
};

describe("account testers", () => {
  const deps = { home: "/v", providers: async () => ({}) };

  it("checks an Anthropic key against the models endpoint", async () => {
    const { fn, calls } = fakeFetch(200);
    const test = createAccountTester(getProvider("claude"), { ...deps, fetch: fn });
    const result = await test(account({ authKind: "api_key" }), "sk-ant-api");
    assert.equal(result.ok, true);
    assert.equal(calls[0]?.url, "https://api.anthropic.com/v1/models");
    assert.equal(calls[0]?.headers["x-api-key"], "sk-ant-api");
  });

  it("reports a rejected key", async () => {
    const { fn } = fakeFetch(401);
    const test = createAccountTester(getProvider("grok"), { ...deps, fetch: fn });
    const result = await test(account({ authKind: "api_key" }), "xai-bad");
    assert.equal(result.ok, false);
    assert.match(result.detail ?? "", /401/);
  });

  it("recognises Claude Code OAuth tokens without a network call", async () => {
    const test = createAccountTester(getProvider("claude"), deps);
    const good = await test(account({ authKind: "oauth_token" }), "sk-ant-oat01-abc");
    const bad = await test(account({ authKind: "oauth_token" }), "sk-ant-api-abc");
    assert.equal(good.ok, true);
    assert.equal(bad.ok, false);
    assert.match(bad.detail ?? "", /setup-token/);
  });

  it("refuses an empty credential", async () => {
    const test = createAccountTester(getProvider("codex"), deps);
    const result = await test(account({ authKind: "api_key" }), null);
    assert.equal(result.ok, false);
  });

  it("asks Claude Code whether a login account is signed in", async (t) => {
    const home = await mkdtemp(join(tmpdir(), "vespiary-tester-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const claude = join(home, "claude");
    await writeFile(
      claude,
      [
        "#!/bin/sh",
        'if [ "$1" = "--version" ]; then echo "2.1.99 (Claude Code)"; exit 0; fi',
        'if [ "$1 $2" = "auth status" ]; then test -f "$CLAUDE_CONFIG_DIR/.credentials.json"; exit $?; fi',
        "exit 2",
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    const test = createAccountTester(getProvider("claude"), {
      home,
      providers: async () => ({ claude: { command: claude } }),
    });
    const before = await test(account({ authKind: "cli_login" }), null);
    assert.equal(before.ok, false);
    assert.match(before.detail ?? "", /not logged in/);
    await mkdir(accountHome(home, "acc_1"), { recursive: true });
    await writeFile(join(accountHome(home, "acc_1"), ".credentials.json"), "{}");
    const after = await test(account({ authKind: "cli_login" }), null);
    assert.deepEqual(after, { ok: true, detail: "logged in" });
  });

  it("keeps account homes inside VESPIARY_HOME", () => {
    assert.equal(accountHome("/v", "acc_1"), "/v/accounts/acc_1");
    assert.throws(() => accountHome("/v", "../etc"), TypeError);
  });
});

describe("detector", () => {
  it("caches per provider until the command changes", async () => {
    const detector = createDetector({ ttlMs: 60_000 });
    const providers = { claude: { command: FAKE_AGENT, env: {} } };
    const first = await detector.detect("claude", providers);
    const second = await detector.detect("claude", providers);
    assert.equal(first, second);
    assert.equal(first.installed, true);
    const missing = await detector.detect("claude", { claude: { command: "/nonexistent/claude", env: {} } });
    assert.equal(missing.installed, false);
  });
});

describe("providers module", () => {
  it("serves provider status and refuses impossible role settings", async (t) => {
    const daemon = await startTestDaemon({ modules: [createModule()] });
    t.after(() => daemon.stop());
    await daemon.adminFetch("/api/v1/settings/providers", {
      method: "PATCH",
      body: { claude: { command: "/nonexistent/claude" } },
    });
    const list = await daemon.adminFetch("/api/v1/providers");
    assert.equal(list.status, 200);
    /** @type {any} */
    const body = await list.json();
    assert.deepEqual(
      body.providers.map((/** @type {any} */ entry) => entry.id),
      ["claude", "codex", "opencode", "grok", "perplexity"],
    );
    const claude = body.providers[0];
    assert.equal(claude.detected.installed, false);
    assert.equal(claude.capabilities.orchestrator, true);
    assert.equal(body.providers[4].roles.orchestrator === null, false);

    const one = await daemon.adminFetch("/api/v1/providers/codex");
    assert.equal(one.status, 200);
    const missing = await daemon.adminFetch("/api/v1/providers/gemini");
    assert.equal(missing.status, 404);

    const refused = await daemon.adminFetch("/api/v1/settings/orchestrator", {
      method: "PATCH",
      body: { provider: "perplexity", model: "sonar-pro" },
    });
    assert.equal(refused.status, 400);
  });
});
