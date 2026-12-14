import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

/**
 * @typedef {ReturnType<typeof createPaths>} Paths
 */

/**
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function resolveHome(env = process.env) {
  if (env.VESPIARY_HOME) return resolve(env.VESPIARY_HOME);
  const dataHome = env.XDG_DATA_HOME || join(env.HOME || homedir(), ".local", "share");
  return resolve(dataHome, "vespiary");
}

/** @param {string} value */
function safeSegment(value) {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value) || value.includes("..")) {
    throw new TypeError(`unsafe path segment: ${JSON.stringify(value)}`);
  }
  return value;
}

/** @param {string} home */
export function createPaths(home) {
  const root = resolve(home);
  const run = join(root, "run");
  return {
    home: root,
    config: join(root, "config.yaml"),
    masterKey: join(root, "master.key"),
    nodeId: join(root, "node-id"),
    db: join(root, "vespiary.db"),
    run,
    socket: join(run, "vespiary.sock"),
    pidfile: join(run, "vespiary.pid"),
    reposDir: join(root, "repos"),
    worktreesDir: join(root, "worktrees"),
    jobsDir: join(root, "jobs"),
    files: join(root, "files"),
    logs: join(root, "logs"),
    messaging: join(root, "messaging"),
    backups: join(root, "backups"),
    orchestrator: join(root, "orchestrator"),
    /** @param {string} project */
    repo: (project) => join(root, "repos", safeSegment(project)),
    /** @param {string} project @param {string} [jobId] */
    worktree: (project, jobId) =>
      jobId === undefined
        ? join(root, "worktrees", safeSegment(project))
        : join(root, "worktrees", safeSegment(project), safeSegment(jobId)),
    /** @param {string} jobId */
    job: (jobId) => {
      const dir = join(root, "jobs", safeSegment(jobId));
      return {
        dir,
        prompt: join(dir, "prompt.md"),
        output: join(dir, "output.jsonl"),
        stderr: join(dir, "stderr.log"),
        result: join(dir, "result.md"),
        status: join(dir, "status.json"),
        pidfile: join(dir, "pid"),
        scratch: join(dir, "scratch"),
      };
    },
  };
}

/**
 * Creates every top-level directory with mode 0700.
 * @param {Paths} paths
 */
export async function ensureHomeDirs(paths) {
  for (const dir of [
    paths.home,
    paths.run,
    paths.reposDir,
    paths.worktreesDir,
    paths.jobsDir,
    paths.files,
    paths.logs,
    paths.messaging,
    paths.backups,
    paths.orchestrator,
  ]) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
  }
}
