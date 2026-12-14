import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";

import { LAUNCHER_PATH } from "../../src/orchestrator/launch.js";

/**
 * @param {string[]} args
 * @returns {Promise<{ code: number, stdout: string, stderr: string }>}
 */
function runLauncher(args) {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [LAUNCHER_PATH, ...args],
      { env: { PATH: process.env.PATH ?? "/usr/bin:/bin", DAEMON_SECRET: "leak" }, timeout: 20_000 },
      (error, stdout, stderr) => {
        const code = error && typeof error.code === "number" ? error.code : 0;
        resolve({ code, stdout: String(stdout), stderr: String(stderr) });
      },
    );
  });
}

describe("orchestrator launcher", () => {
  /** @type {string} */
  let dir;
  before(async () => {
    dir = await mkdtemp(join(tmpdir(), "vespiary-launch-"));
  });
  after(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("runs the command with exactly the env file's environment, deletes the file and passes the exit code", async () => {
    const envFile = join(dir, "env.json");
    await writeFile(envFile, JSON.stringify({ VESPIARY_TOKEN: "vsp_x", PATH: process.env.PATH }), { mode: 0o600 });
    const result = await runLauncher([
      envFile,
      process.execPath,
      "-e",
      "process.stdout.write(JSON.stringify(Object.keys(process.env).sort())); process.exit(7)",
    ]);
    assert.equal(result.code, 7);
    const names = JSON.parse(result.stdout);
    assert.ok(names.includes("VESPIARY_TOKEN"));
    assert.ok(!names.includes("DAEMON_SECRET"));
    await assert.rejects(access(envFile), { code: "ENOENT" });
  });

  it("reports a command that cannot start", async () => {
    const envFile = join(dir, "env2.json");
    await writeFile(envFile, "{}", { mode: 0o600 });
    const result = await runLauncher([envFile, join(dir, "no-such-agent")]);
    assert.equal(result.code, 127);
    assert.match(result.stderr, /cannot start/);
  });

  it("explains its usage", async () => {
    const result = await runLauncher([]);
    assert.equal(result.code, 2);
    assert.match(result.stderr, /usage/);
  });
});
