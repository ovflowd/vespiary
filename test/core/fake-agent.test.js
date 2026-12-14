import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const AGENT = fileURLToPath(new URL("../helpers/fake-agent.js", import.meta.url));
const dir = await mkdtemp(join(tmpdir(), "vespiary-fake-agent-"));
after(() => rm(dir, { recursive: true, force: true }));

/**
 * @param {string[]} args
 * @param {Record<string, string>} env
 * @returns {Promise<{ code: number | null, signal: string | null, stdout: string, stderr: string }>}
 */
function runAgent(args, env) {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [AGENT, ...args],
      { env: { PATH: process.env.PATH ?? "", ...env } },
      (error, stdout, stderr) => {
        const failure = /** @type {(Error & { code?: number, signal?: string }) | null} */ (error);
        resolve({ code: failure ? (failure.code ?? null) : 0, signal: failure?.signal ?? null, stdout, stderr });
      },
    );
  });
}

describe("fake agent helper", () => {
  it("echoes argv, streams JSON lines with usage and writes the result file", async () => {
    const result = join(dir, "result.md");
    const { code, stdout, stderr } = await runAgent(["exec", "-o", result, "--json"], {
      FAKE_AGENT_RESULT: "patched it",
      FAKE_AGENT_STDERR: "note",
      VESPIARY_TOKEN: "x",
    });
    assert.equal(code, 0);
    const lines = stdout
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.deepEqual(lines[0].argv, ["exec", "-o", result, "--json"]);
    assert.deepEqual(lines[0].env, ["FAKE_AGENT_RESULT", "FAKE_AGENT_STDERR", "VESPIARY_TOKEN"]);
    assert.equal(lines.find((line) => line.type === "usage")?.input_tokens, 1200);
    assert.equal(lines.at(-1).type, "result");
    assert.equal(stderr.trim(), "note");
    const written = await readFile(result, "utf8");
    assert.equal(written, "patched it\n");
  });

  it("exits with the configured code, prints custom lines and can crash", async () => {
    const linesFile = join(dir, "lines.jsonl");
    await writeFile(linesFile, '{"type":"custom"}\nplain text\n');
    const custom = await runAgent([], { FAKE_AGENT_LINES_FILE: linesFile, FAKE_AGENT_EXIT: "3" });
    assert.equal(custom.code, 3);
    assert.deepEqual(custom.stdout.trim().split("\n").slice(1), ['{"type":"custom"}', "plain text"]);
    const crashed = await runAgent(["--result", join(dir, "never.md")], { FAKE_AGENT_CRASH: "1" });
    assert.equal(crashed.signal, "SIGKILL");
    await assert.rejects(readFile(join(dir, "never.md")));
  });
});
