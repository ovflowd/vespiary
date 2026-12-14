import { spawn } from "node:child_process";
import { readFile, unlink } from "node:fs/promises";
import { fileURLToPath } from "node:url";

export const LAUNCHER_PATH = fileURLToPath(import.meta.url);

/**
 * Runs inside the tmux pane: `node launch.js <env-file> <command> [args...]`. The provider's environment (credentials,
 * the orchestrator token) travels in a 0600 file that is deleted on read, so it never appears in a process command
 * line or in the tmux server's environment. The command gets exactly that environment and the pane's terminal.
 * @param {string[]} argv  arguments after the script path
 * @returns {Promise<number>} exit code
 */
export async function launch(argv) {
  const [envFile, command, ...args] = argv;
  if (!envFile || !command) {
    process.stderr.write("usage: launch.js <env-file> <command> [args...]\n");
    return 2;
  }
  let env;
  try {
    const text = await readFile(envFile, "utf8");
    env = JSON.parse(text);
  } finally {
    await unlink(envFile).catch(() => {});
  }
  return new Promise((resolve) => {
    const child = spawn(command, args, { stdio: "inherit", env });
    for (const signal of /** @type {const} */ (["SIGTERM", "SIGHUP", "SIGINT"])) {
      process.on(signal, () => {
        child.kill(signal);
      });
    }
    child.on("error", (error) => {
      process.stderr.write(`vespiary: cannot start ${command}: ${error.message}\n`);
      resolve(127);
    });
    child.on("close", (code, signal) => {
      resolve(code ?? (signal ? 128 : 1));
    });
  });
}

if (import.meta.main) {
  process.exitCode = await launch(process.argv.slice(2));
}
