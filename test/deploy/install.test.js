import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, beforeEach, describe, it } from "node:test";
import { promisify } from "node:util";

import { ROOT } from "./helpers.js";

const execFileAsync = promisify(execFile);
const SCRIPT = join(ROOT, "scripts", "install.sh");

/** @type {string[]} */
const dirs = [];

/** @type {string[]} */
const lockedDirs = [];

after(async () => {
  for (const dir of lockedDirs) await chmod(dir, 0o755);
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

/**
 * A sandbox with fake `node` and `npm` on PATH. The fake npm records its arguments, answers `prefix --global` with
 * `globalPrefix`, and on install writes a fake `vespiary` into the prefix that records its own arguments.
 * @param {{ nodeVersion?: string, readOnlyPrefix?: boolean }} [options]
 */
async function sandbox({ nodeVersion = "24.12.0", readOnlyPrefix = false } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "vespiary-install-"));
  dirs.push(dir);
  const bin = join(dir, "bin");
  const home = join(dir, "home");
  await mkdir(bin);
  await mkdir(home);
  const log = join(dir, "calls.log");
  const prefix = join(dir, "global");
  await mkdir(join(prefix, "lib"), { recursive: true });
  if (readOnlyPrefix) {
    for (const locked of [join(prefix, "lib"), prefix]) {
      await chmod(locked, 0o555);
      lockedDirs.push(locked);
    }
  }
  await writeFile(join(bin, "node"), `#!/bin/sh\necho ${nodeVersion}\n`);
  await writeFile(
    join(bin, "npm"),
    `#!/bin/sh
if [ "$1" = prefix ]; then echo "${prefix}"; exit 0; fi
echo "npm $*" >> "${log}"
while [ "$#" -gt 0 ]; do
  if [ "$1" = --prefix ]; then target=$2; fi
  shift
done
mkdir -p "$target/bin"
printf '#!/bin/sh\\necho "vespiary $*" >> "${log}"\\n[ ! -t 0 ] || echo "on a terminal" >> "${log}"\\n' > "$target/bin/vespiary"
chmod +x "$target/bin/vespiary"
`,
  );
  await chmod(join(bin, "node"), 0o755);
  await chmod(join(bin, "npm"), 0o755);

  /**
   * Runs the script with its input piped, as `curl ... | sh` does: under setsid there is no terminal at all, and with
   * `terminal` it runs inside a pseudo-terminal of its own, as in a person's shell.
   * @param {string[]} args
   * @param {{ terminal?: boolean }} [options]
   */
  const run = async (args, { terminal = false } = {}) => {
    const env = { PATH: `${bin}:/usr/bin:/bin`, HOME: home };
    /** @type {[string, string[]]} */
    const [file, argv] = terminal
      ? ["script", ["-qec", `printf '' | sh '${SCRIPT}' ${args.join(" ")}`, "/dev/null"]]
      : ["setsid", ["-w", "sh", SCRIPT, ...args]];
    try {
      const { stdout, stderr } = await execFileAsync(file, argv, { env, timeout: 10_000 });
      return { code: 0, stdout, stderr };
    } catch (error) {
      const failure = /** @type {{ code: number, stdout: string, stderr: string }} */ (error);
      return { code: failure.code, stdout: failure.stdout, stderr: failure.stderr };
    }
  };
  const calls = async () => {
    try {
      const text = await readFile(log, "utf8");
      return text.trim().split("\n");
    } catch {
      return [];
    }
  };
  return { dir, home, prefix, run, calls };
}

describe("scripts/install.sh", () => {
  /** @type {Awaited<ReturnType<typeof sandbox>>} */
  let box;

  beforeEach(async () => {
    box = await sandbox();
  });

  it("installs the requested version into the writable global prefix and runs init with the rest", async () => {
    const result = await box.run(["--version", "0.1.0", "--", "--orchestrator", "claude", "--non-interactive"]);
    assert.equal(result.code, 0, result.stderr);
    const calls = await box.calls();
    assert.deepEqual(calls, [
      `npm install --global --prefix ${box.prefix} --no-fund --no-audit vespiary@0.1.0`,
      "vespiary init --orchestrator claude --non-interactive",
    ]);
  });

  it("asks init's questions on the terminal when the script itself arrives on standard input", async () => {
    const result = await box.run([], { terminal: true });
    assert.equal(result.code, 0, result.stderr);
    const calls = await box.calls();
    assert.deepEqual(calls.slice(1), ["vespiary init", "on a terminal"]);
  });

  it("says init asks nothing when there is no terminal at all", async () => {
    const result = await box.run([]);
    assert.equal(result.code, 0, result.stderr);
    const calls = await box.calls();
    assert.deepEqual(calls.slice(1), ["vespiary init"]);
    assert.match(result.stdout, /No terminal to ask on/);
  });

  it("only installs with --no-init", async () => {
    const result = await box.run(["--no-init"]);
    assert.equal(result.code, 0, result.stderr);
    const calls = await box.calls();
    assert.deepEqual(calls, [`npm install --global --prefix ${box.prefix} --no-fund --no-audit vespiary@latest`]);
    assert.match(result.stdout, /init/);
  });

  // root can write anywhere, so there is nothing to fall back from.
  it(
    "falls back to ~/.local without a writable global prefix, and says when it is not on PATH",
    {
      skip: process.getuid?.() === 0,
    },
    async () => {
      const locked = await sandbox({ readOnlyPrefix: true });
      const result = await locked.run(["--no-init"]);
      assert.equal(result.code, 0, result.stderr);
      const calls = await locked.calls();
      assert.deepEqual(calls, [
        `npm install --global --prefix ${join(locked.home, ".local")} --no-fund --no-audit vespiary@latest`,
      ]);
      assert.match(result.stdout, /is not on your PATH/);
    },
  );

  it("takes an explicit prefix and package spec", async () => {
    const prefix = join(box.dir, "custom");
    const result = await box.run(["--prefix", prefix, "--package", "github:ovflowd/vespiary#main", "--no-init"]);
    assert.equal(result.code, 0, result.stderr);
    const calls = await box.calls();
    assert.deepEqual(calls, [
      `npm install --global --prefix ${prefix} --no-fund --no-audit github:ovflowd/vespiary#main`,
    ]);
  });

  it("refuses Node older than 24.12 before installing anything", async () => {
    for (const version of ["22.20.0", "24.11.1"]) {
      const old = await sandbox({ nodeVersion: version });
      const result = await old.run([]);
      assert.equal(result.code, 1);
      assert.match(result.stderr, /too old/);
      const calls = await old.calls();
      assert.deepEqual(calls, []);
    }
  });

  it("accepts newer majors", async () => {
    const newer = await sandbox({ nodeVersion: "26.0.0" });
    const result = await newer.run(["--no-init"]);
    assert.equal(result.code, 0, result.stderr);
  });

  it("rejects unknown options and odd versions", async () => {
    const unknown = await box.run(["--frobnicate"]);
    assert.equal(unknown.code, 1);
    assert.match(unknown.stderr, /unknown option/);
    const odd = await box.run(["--version", "$(reboot)"]);
    assert.equal(odd.code, 1);
    assert.match(odd.stderr, /must be a version/);
    const calls = await box.calls();
    assert.deepEqual(calls, []);
  });

  it("never runs sudo", async () => {
    const text = await readFile(SCRIPT, "utf8");
    assert.doesNotMatch(text.replace(/^\s*#.*$/gm, ""), /\bsudo\b/);
  });
});
