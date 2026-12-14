import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { createLogger } from "../../src/core/logger.js";
import { createPaths } from "../../src/core/paths.js";
import { gitEnv } from "../../src/executor/git.js";
import { withUserRuntimeDir } from "../../src/executor/launcher.js";
import { isProcessAlive, parseProcStat, processStartTime, processTree } from "../../src/executor/proc.js";
import { createWorkspaceManager, parseConfigList } from "../../src/executor/workspace.js";
import { createSourceRepo } from "./setup.js";

/**
 * Plain git (no `-c user.*` overrides) so reads see the repository's own config.
 * @param {string} cwd
 * @param {string[]} args
 */
const git = (cwd, args) =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: { PATH: process.env.PATH, HOME: cwd, GIT_CONFIG_NOSYSTEM: "1" },
  }).trim();

/** @param {number} pid @param {number} ppid */
const proc = (pid, ppid) => ({ pid, ppid, state: "S", pgrp: pid, utime: 0, stime: 0, startTime: 0, rssPages: 0 });

describe("/proc parsing", () => {
  it("counts fields after the last parenthesis, whatever the command name holds", () => {
    const fields = ["S", "1", "4242", "4242"];
    while (fields.length < 19) fields.push("0");
    fields[11] = "150";
    fields[12] = "50";
    fields.push("1234567", "0", "321");
    const stat = parseProcStat(`4243 (weird ) (name) ${fields.join(" ")}`);
    assert.ok(stat);
    assert.equal(stat.pid, 4243);
    assert.equal(stat.state, "S");
    assert.equal(stat.ppid, 1);
    assert.equal(stat.pgrp, 4242);
    assert.equal(stat.utime, 150);
    assert.equal(stat.stime, 50);
    assert.equal(stat.startTime, 1234567);
    assert.equal(stat.rssPages, 321);
  });

  it("walks a process tree from its roots", () => {
    const tree = processTree([proc(1, 0), proc(10, 1), proc(11, 10), proc(12, 11), proc(20, 1)], [10]);
    assert.deepEqual(tree.map((entry) => entry.pid).toSorted(), [10, 11, 12]);
  });

  it("tells a live process from a recycled pid", async (t) => {
    const start = await processStartTime(process.pid);
    if (start === null) {
      t.skip("no /proc");
      return;
    }
    const self = await isProcessAlive(process.pid, start);
    assert.equal(self, true);
    const reused = await isProcessAlive(process.pid, start + 1);
    assert.equal(reused, false);
    const none = await isProcessAlive(0, null);
    assert.equal(none, false);
  });
});

describe("git environment", () => {
  it("drops inherited GIT_* variables except the ones choosing how to authenticate", () => {
    const env = gitEnv({
      PATH: "/bin",
      GIT_DIR: "/elsewhere/.git",
      GIT_WORK_TREE: "/elsewhere",
      GIT_SSH_COMMAND: "ssh -i key",
    });
    assert.deepEqual(env, { PATH: "/bin", GIT_SSH_COMMAND: "ssh -i key", GIT_TERMINAL_PROMPT: "0" });
  });
});

describe("shared repository guards", () => {
  it("restores config a job changed and keeps the polluted copy as evidence", async (t) => {
    const source = await createSourceRepo();
    const home = await mkdtemp(join(tmpdir(), "vespiary-guard-"));
    t.after(async () => {
      await rm(source, { recursive: true, force: true });
      await rm(home, { recursive: true, force: true });
    });
    git(source, ["config", "user.name", "Original"]);
    const manager = createWorkspaceManager({
      paths: createPaths(home),
      env: gitEnv({ PATH: process.env.PATH, HOME: home }),
      log: createLogger({ level: "silent" }),
    });
    const commonDir = join(source, ".git");
    const snapshot = await manager.snapshot(commonDir);
    assert.ok(snapshot);
    assert.ok(snapshot.config.some(([key, value]) => key === "user.name" && value === "Original"));

    git(source, ["config", "user.name", "Test Fixture"]);
    git(source, ["config", "core.bare", "true"]);
    git(source, ["config", "remote.origin.url", "/tmp/fixture"]);
    const findings = await manager.repair({ commonDir, snapshot, evidenceDir: home, remote: false });
    assert.equal(findings.length, 1);
    assert.equal(git(source, ["config", "user.name"]), "Original");
    assert.equal(git(source, ["config", "core.bare"]), "false");
    assert.throws(() => git(source, ["config", "remote.origin.url"]));
    const polluted = await readFile(join(home, "git-config.polluted"), "utf8");
    assert.match(polluted, /Test Fixture/);

    const clean = await manager.repair({ commonDir, snapshot, evidenceDir: home, remote: false });
    assert.deepEqual(clean, []);
  });

  it("parses git config listings with spaces in values", () => {
    assert.deepEqual(parseConfigList("user.name A B\ncore.bare false\n"), [
      ["user.name", "A B"],
      ["core.bare", "false"],
    ]);
  });
});

describe("systemd launcher environment", () => {
  it("finds the user manager's runtime directory only when it is not set already", async () => {
    const set = { XDG_RUNTIME_DIR: "/somewhere" };
    const kept = await withUserRuntimeDir(set);
    assert.equal(kept, set);
    const filled = await withUserRuntimeDir({ PATH: "/bin" });
    const dir = `/run/user/${process.getuid?.()}`;
    const exists = await access(dir).then(
      () => true,
      () => false,
    );
    assert.deepEqual(filled, exists ? { PATH: "/bin", XDG_RUNTIME_DIR: dir } : { PATH: "/bin" });
  });
});
