import assert from "node:assert/strict";
import { appendFile, mkdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";

import { createModule } from "../../src/security/index.js";
import { startTestDaemon } from "../helpers/daemon.js";
import { waitUntil } from "../helpers/wait.js";

describe("security module", () => {
  /** @type {Awaited<ReturnType<typeof startTestDaemon>>} */
  let daemon;

  before(async () => {
    daemon = await startTestDaemon({ modules: [createModule()] });
  });

  after(async () => {
    await daemon.stop();
  });

  const readGateConfig = async () => {
    const text = await readFile(join(daemon.home, "gate.json"), "utf8");
    return JSON.parse(text);
  };

  it("writes gate.json privately with Vespiary's own secrets protected", async () => {
    const config = await readGateConfig();
    assert.equal(config.enabled, true);
    assert.equal(config.approvalTimeoutSec, 600);
    assert.ok(config.protectedPaths.includes(join(daemon.home, "master.key")));
    assert.ok(config.protectedPaths.includes(join(daemon.home, "gate.json")), "agents cannot switch the gate off");
    assert.equal(config.auditLog, join(daemon.home, "logs", "gate-audit.jsonl"));
    const info = await stat(join(daemon.home, "gate.json"));
    assert.equal(info.mode & 0o777, 0o600);
  });

  it("rewrites gate.json when the gate or approval settings change", async () => {
    const response = await daemon.adminFetch("/api/v1/settings/security", {
      method: "PATCH",
      body: { gate: { extraAsk: ["terraform\\s+apply"] } },
    });
    assert.equal(response.status, 200);
    await daemon.services.settings.update("messaging", { approvals: { timeoutSec: 120 } }, { by: "test" });
    /** @type {any} */
    let config;
    await waitUntil(
      async () => {
        config = await readGateConfig();
        return config.approvalTimeoutSec === 120;
      },
      { what: "gate.json to pick up the approval timeout" },
    );
    assert.deepEqual(config.extraAsk, ["terraform\\s+apply"]);
    assert.equal(config.approvalTimeoutSec, 120);
  });

  it("refuses extra patterns that are not valid regular expressions", async () => {
    const response = await daemon.adminFetch("/api/v1/settings/security", {
      method: "PATCH",
      body: { gate: { extraDeny: ["(unclosed"] } },
    });
    assert.equal(response.status, 400);
    /** @type {any} */
    const body = await response.json();
    assert.match(body.error.message, /invalid pattern "\(unclosed"/);
  });

  it("checks commands and paths against the live rules", async () => {
    const check = async (/** @type {Record<string, string>} */ body) => {
      const response = await daemon.adminFetch("/api/v1/security/gate/check", { method: "POST", body });
      assert.equal(response.status, 200);
      /** @type {any} */
      const result = await response.json();
      return result;
    };
    const denied = await check({ command: "gh auth token" });
    assert.deepEqual(denied, {
      decision: "deny",
      why: "gh credential command (token/login/refresh)",
    });
    const custom = await check({ command: "terraform apply -auto-approve" });
    assert.equal(custom.decision, "ask");
    const harmless = await check({ command: "npm test" });
    assert.deepEqual(harmless, { decision: null, why: null });
    const edit = await check({ tool: "Edit", path: join(daemon.home, "config.yaml") });
    assert.equal(edit.decision, "deny");
  });

  it("lists the rules and serves the audit log tail", async () => {
    const rules = await daemon.adminFetch("/api/v1/security/gate");
    /** @type {any} */
    const body = await rules.json();
    assert.ok(body.rules.deny.length > 0);
    await mkdir(join(daemon.home, "logs"), { recursive: true });
    await appendFile(
      join(daemon.home, "logs", "gate-audit.jsonl"),
      `${JSON.stringify({ decision: "deny", why: "x" })}\nnot json\n`,
    );
    const audit = await daemon.adminFetch("/api/v1/security/gate/audit?tail=10");
    /** @type {any} */
    const entries = await audit.json();
    assert.deepEqual(entries.entries, [{ decision: "deny", why: "x" }]);
  });

  it("reports the signer as unreachable when it is not running", async () => {
    const response = await daemon.adminFetch("/api/v1/security/signer");
    /** @type {any} */
    const body = await response.json();
    assert.equal(body.enabled, false);
    assert.equal(body.reachable, false);
  });
});
