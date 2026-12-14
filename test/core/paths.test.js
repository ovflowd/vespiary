import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { createPaths, resolveHome } from "../../src/core/paths.js";

describe("paths", () => {
  it("resolves VESPIARY_HOME, then XDG_DATA_HOME, then ~/.local/share", () => {
    assert.equal(resolveHome({ VESPIARY_HOME: "/data/v" }), "/data/v");
    assert.equal(resolveHome({ XDG_DATA_HOME: "/x" }), "/x/vespiary");
    assert.equal(resolveHome({ HOME: "/home/u" }), "/home/u/.local/share/vespiary");
  });

  it("lays out the home directory", () => {
    const paths = createPaths("/v");
    assert.equal(paths.socket, "/v/run/vespiary.sock");
    assert.equal(paths.db, "/v/vespiary.db");
    assert.equal(paths.worktree("demo", "j_1"), "/v/worktrees/demo/j_1");
    assert.equal(paths.repo("demo"), "/v/repos/demo");
    const job = paths.job("j_1");
    assert.equal(job.output, "/v/jobs/j_1/output.jsonl");
    assert.equal(job.status, "/v/jobs/j_1/status.json");
    assert.equal(job.scratch, "/v/jobs/j_1/scratch");
  });

  it("refuses path traversal in segments", () => {
    const paths = createPaths("/v");
    assert.throws(() => paths.job("../etc"), TypeError);
    assert.throws(() => paths.repo("a/b"), TypeError);
    assert.throws(() => paths.worktree("ok", ".."), TypeError);
  });
});
