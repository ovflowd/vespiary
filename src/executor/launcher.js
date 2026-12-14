import { spawn } from "node:child_process";
import { open, stat } from "node:fs/promises";

import { VespiaryError } from "../core/errors.js";
import { commandFailure, runCommand } from "../core/process.js";

/**
 * systemd-run flags (systemd-run(1)): `--setenv=NAME` without a value copies NAME from systemd-run's own environment,
 * which keeps credentials off the command line.
 */
export const SYSTEMD_RUN_FLAGS = Object.freeze({
  user: "--user",
  unit: "--unit",
  collect: "--collect",
  quiet: "--quiet",
  workingDirectory: "--working-directory",
  setenv: "--setenv",
});

/** @param {string} jobId */
export const unitName = (jobId) => `vespiary-job-${jobId}`;

/**
 * `env` with `XDG_RUNTIME_DIR` set to `/run/user/<uid>` when it is missing and that directory exists. A daemon run by
 * a system unit has no login session, so without this `systemctl --user` cannot find the (lingering) user manager.
 * @param {Record<string, string>} env
 * @returns {Promise<Record<string, string>>}
 */
export async function withUserRuntimeDir(env) {
  if (env.XDG_RUNTIME_DIR || typeof process.getuid !== "function") return env;
  const dir = `/run/user/${process.getuid()}`;
  const exists = await stat(dir).then(
    (info) => info.isDirectory(),
    () => false,
  );
  return exists ? { ...env, XDG_RUNTIME_DIR: dir } : env;
}

/**
 * A user service manager is reachable (systemd-run --user would work).
 * @param {Record<string, string>} env
 */
export async function systemdAvailable(env) {
  if (process.platform !== "linux") return false;
  const which = await runCommand("systemd-run", ["--version"], { env, timeoutMs: 5000 });
  if (which.code !== 0) return false;
  const manager = await runCommand("systemctl", ["--user", "show-environment"], { env, timeoutMs: 5000 });
  return manager.code === 0;
}

/**
 * @typedef {object} LaunchRequest
 * @property {string} jobId
 * @property {string[]} argv          the wrapper command line (`node …/vespiary.js exec-wrapper --job <id>`)
 * @property {Record<string, string>} env
 * @property {string} cwd
 * @property {string} logFile         the wrapper's own stdout/stderr (detached launcher)
 * @property {'systemd' | 'detached'} launcher
 */

/**
 * Starts the exec wrapper so it outlives the daemon: either as a transient user unit (cgroup accounting, survives a
 * daemon restart under any KillMode), or as a detached process in its own session and process group.
 * @param {LaunchRequest} request
 * @returns {Promise<{ launcher: 'systemd' | 'detached', pid: number | null, unit: string | null }>}
 */
export async function launchWrapper(request) {
  const [command, ...args] = request.argv;
  if (!command) throw new TypeError("empty wrapper command");
  if (request.launcher === "systemd") {
    const unit = unitName(request.jobId);
    const setenv = Object.keys(request.env).map((name) => `${SYSTEMD_RUN_FLAGS.setenv}=${name}`);
    const result = await runCommand(
      "systemd-run",
      [
        SYSTEMD_RUN_FLAGS.user,
        SYSTEMD_RUN_FLAGS.unit,
        unit,
        SYSTEMD_RUN_FLAGS.collect,
        SYSTEMD_RUN_FLAGS.quiet,
        `${SYSTEMD_RUN_FLAGS.workingDirectory}=${request.cwd}`,
        ...setenv,
        "--",
        command,
        ...args,
      ],
      { env: request.env, timeoutMs: 30_000 },
    );
    if (result.code !== 0) {
      throw new VespiaryError("E_UNAVAILABLE", `systemd-run failed: ${commandFailure(result)}`);
    }
    return { launcher: "systemd", pid: null, unit };
  }
  const log = await open(request.logFile, "a", 0o600);
  try {
    const child = spawn(command, args, {
      cwd: request.cwd,
      env: request.env,
      detached: true,
      stdio: ["ignore", log.fd, log.fd],
    });
    await new Promise((resolve, reject) => {
      child.once("spawn", resolve);
      child.once("error", reject);
    });
    child.unref();
    return { launcher: "detached", pid: child.pid ?? null, unit: null };
  } finally {
    await log.close();
  }
}
