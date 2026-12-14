import { createWriteStream } from "node:fs";
import { lstat, readdir, readlink, realpath, rm, statfs, unlink, utimes } from "node:fs/promises";
import { basename, join, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import { createGzip } from "node:zlib";

import { isVespiaryError } from "../core/errors.js";
import { isNotFound, openNoFollow, pathExists } from "../core/fs.js";
import { minimalEnv, runCommand } from "../core/process.js";
import { stateFile } from "../executor/state.js";
import { HARDENED_GIT } from "../executor/workspace.js";

/** @import { Services } from '../services/index.js' */
/** @import { Paths } from '../core/paths.js' */
/** @import { CommandResult } from '../core/process.js' */

/**
 * Disk janitor (generic port of the legacy `orch_janitor.py`). Rules scale with disk pressure so the disk cannot grow
 * without bound: `normal` below `janitor.diskPressurePct` used (default 75 %; full pass at most every 8 h), `pressure`
 * from there (every run, shorter ages), `critical` from `janitor.diskCriticalPct` (default 90 %; shortest ages, docker
 * prune of everything unused). It never touches data, keys or job
 * results, nor anything in use: a worktree is removed only when `git status` finds it clean, so dirty trees stay, and a
 * HEAD on no branch or tag (commits nothing else references) is kept too; branches stay in the repository.
 */

export const LEVELS = /** @type {const} */ (["normal", "pressure", "critical"]);
const FULL_EVERY_MS = 8 * 3_600_000;
const LOG_GZIP_HOURS = [8, 4, 2];
const LOG_RETENTION_CAP_DAYS = [Infinity, 7, 2];
const DOCKER_AGE_HOURS = [8, 4, 1];
const GZIP_MIN_BYTES = 4096;
const ACTIVE_JOB_STATES = new Set(["queued", "leased", "running"]);
const JOB_LOG_FILES = ["output.jsonl", "stderr.log"];
const SIZE_SCAN_LIMIT = 200_000;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** @typedef {typeof LEVELS[number]} DiskLevel */
/**
 * @typedef {(args: string[], options?: { cwd?: string, timeoutMs?: number, env?: Record<string, string> })
 *   => Promise<CommandResult>} CommandRunner   `env` adds to the runner's own environment
 */

/**
 * @typedef {object} JanitorAction
 * @property {string} what
 * @property {string} path
 * @property {number} bytes
 * @property {boolean} done     true only when the action ran (apply mode) and succeeded
 * @property {string} note
 */

/**
 * @typedef {object} JanitorReport
 * @property {number} at
 * @property {string} nodeId
 * @property {boolean} apply
 * @property {DiskLevel} level
 * @property {{ path: string, usedPct: number, freeBytes: number }} disk
 * @property {boolean} ranFull
 * @property {number | null} lastFullAt
 * @property {JanitorAction[]} actions
 * @property {number} reclaimableBytes   bytes freed (apply) or that would be freed (dry run), estimated
 * @property {{ events: number | null, samples: number | null, audit: number | null } | null} pruned
 * @property {string} alert
 */

/**
 * @typedef {object} JanitorDeps
 * @property {CommandRunner} git
 * @property {CommandRunner} docker
 * @property {() => Promise<Set<string>>} busyPaths
 * @property {(path: string) => Promise<{ usedPct: number, freeBytes: number }>} diskUsage
 */

/**
 * @param {string} command
 * @param {Record<string, string>} [env]
 * @returns {CommandRunner}
 */
export function createCommandRunner(command, env) {
  return async (args, options = {}) => {
    const result = await runCommand(command, args, {
      cwd: options.cwd,
      timeoutMs: options.timeoutMs ?? 120_000,
      env: { ...(env ?? { ...minimalEnv(process.env), LC_ALL: "C" }), ...options.env },
    });
    return result.code === null ? { ...result, stderr: result.stderr || (result.error ?? "") } : result;
  };
}

/** @param {string} path */
export async function diskUsage(path) {
  const info = await statfs(path);
  const total = info.blocks * info.bsize;
  const free = info.bavail * info.bsize;
  return { usedPct: total > 0 ? Math.round((1 - info.bavail / info.blocks) * 1000) / 10 : 0, freeBytes: free };
}

/**
 * Directories some process uses as cwd or has files open in (Linux `/proc`; empty elsewhere).
 * @returns {Promise<Set<string>>}
 */
export async function busyPaths() {
  /** @type {Set<string>} */
  const busy = new Set();
  let pids;
  try {
    const names = await readdir("/proc");
    pids = names.filter((name) => /^\d+$/.test(name));
  } catch {
    return busy;
  }
  for (const pid of pids) {
    try {
      const cwd = await readlink(`/proc/${pid}/cwd`);
      busy.add(cwd);
      const fds = await readdir(`/proc/${pid}/fd`);
      for (const fd of fds) {
        try {
          const target = await readlink(`/proc/${pid}/fd/${fd}`);
          if (target.startsWith("/")) busy.add(target);
        } catch {
          // The descriptor closed between readdir and readlink.
        }
      }
    } catch {
      // Process gone, or not ours to inspect.
    }
  }
  return busy;
}

/** @returns {JanitorDeps} */
export function defaultJanitorDeps() {
  return { git: createCommandRunner("git"), docker: createCommandRunner("docker"), busyPaths, diskUsage };
}

/**
 * @param {number} usedPct
 * @param {{ diskPressurePct: number, diskCriticalPct: number }} [thresholds]
 * @returns {0 | 1 | 2}
 */
export function pressureLevel(usedPct, thresholds = { diskPressurePct: 75, diskCriticalPct: 90 }) {
  if (usedPct >= thresholds.diskCriticalPct) return 2;
  if (usedPct >= thresholds.diskPressurePct) return 1;
  return 0;
}

/**
 * @template T
 * @param {T[]} values
 * @param {number} level
 * @returns {T}
 */
const byLevel = (values, level) => /** @type {T} */ (values[Math.min(level, values.length - 1)]);

/** @param {string} path */
async function listDirs(path) {
  try {
    const entries = await readdir(path, { withFileTypes: true });
    return entries.filter((entry) => entry.isDirectory()).map((entry) => join(path, entry.name));
  } catch (error) {
    if (isNotFound(error)) return [];
    throw error;
  }
}

/**
 * Newest mtime under `path` (to `depth` levels, skipping node_modules and .git), so a worktree someone touched recently
 * is never idle because its top directory is old.
 * @param {string} path
 * @param {number} [depth]
 */
export async function newestMtime(path, depth = 3) {
  const info = await lstat(path);
  let newest = info.mtimeMs;
  if (!info.isDirectory() || depth <= 0) return newest;
  const entries = await readdir(path, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name === "node_modules" || entry.name === ".git") continue;
    const child = join(path, entry.name);
    try {
      let mtime = 0;
      if (entry.isDirectory() && !entry.isSymbolicLink()) mtime = await newestMtime(child, depth - 1);
      const childInfo = await lstat(child);
      const own = childInfo.mtimeMs;
      newest = Math.max(newest, mtime, own);
    } catch {
      // Removed while scanning.
    }
  }
  return newest;
}

/**
 * Apparent size of a tree (symlinks not followed), stopping after a bounded number of entries.
 * @param {string} path
 */
export async function treeSize(path) {
  let total = 0;
  let seen = 0;
  /** @type {string[]} */
  const stack = [path];
  while (stack.length > 0 && seen < SIZE_SCAN_LIMIT) {
    const current = /** @type {string} */ (stack.pop());
    try {
      const info = await lstat(current);
      seen++;
      total += info.size;
      if (info.isDirectory()) {
        const names = await readdir(current);
        for (const name of names) stack.push(join(current, name));
      }
    } catch {
      // Removed while scanning.
    }
  }
  return total;
}

/**
 * @param {string} path
 * @param {Set<string>} busy
 */
function inUse(path, busy) {
  const prefix = path.endsWith(sep) ? path : path + sep;
  for (const entry of busy) {
    if (entry === path || entry.startsWith(prefix)) return true;
  }
  return false;
}

/**
 * Deletes a directory only when it resolves inside one of `roots` and is not itself a symlink.
 * @param {string} path
 * @param {string[]} roots
 */
async function safeRemoveTree(path, roots) {
  const info = await lstat(path);
  if (info.isSymbolicLink()) throw new Error("refusing to delete a symlink");
  const real = await realpath(path);
  const resolvedRoots = await Promise.all(roots.map((root) => realpath(root).catch(() => root)));
  if (!resolvedRoots.some((root) => real.startsWith(root.endsWith(sep) ? root : root + sep))) {
    throw new Error(`refusing to delete outside ${roots.join(", ")}`);
  }
  await rm(path, { recursive: true, force: true });
}

/**
 * Job logs sit in directories the agent can write: the log is read only if it is still a regular file, and the copy
 * is created exclusively so a planted `.gz` symlink cannot redirect the write.
 * @param {string} path
 */
async function gzipFile(path) {
  const opened = await openNoFollow(path, "file");
  if (!opened) throw new Error("not a regular file");
  const info = await opened.handle.stat();
  const output = createWriteStream(`${path}.gz`, { flags: "wx", mode: 0o600 });
  try {
    await pipeline(opened.handle.createReadStream(), createGzip(), output);
  } catch (error) {
    if (!output.pending) await rm(`${path}.gz`, { force: true });
    throw error;
  }
  await utimes(`${path}.gz`, info.atime, info.mtime);
  await unlink(path);
}

/**
 * Whether a job may still use its directories: the executor on this node tracks it (its state file exists; on a
 * satellite that is the only local trace of a job), or the store says it is not finished. A store error aborts the
 * pass rather than counting as finished.
 * @param {Services} services
 * @param {Paths} paths
 * @param {string} id
 */
async function jobActive(services, paths, id) {
  const tracked = await pathExists(stateFile(paths, id));
  if (tracked) return true;
  try {
    const job = await services.jobs.get(id);
    return ACTIVE_JOB_STATES.has(job.state);
  } catch (error) {
    if (isVespiaryError(error) && error.code === "E_NOT_FOUND") return false;
    throw error;
  }
}

/**
 * @param {object} options
 * @param {Services} options.services
 * @param {Paths} options.paths
 * @param {string} options.nodeId
 * @param {number} options.now
 * @param {boolean} options.apply
 * @param {boolean} [options.full]       run the full pass even when it is not due
 * @param {boolean} options.leader       prune shared tables (events, samples, audit) only on the leader
 * @param {number | null} [options.lastFullAt]
 * @param {JanitorDeps} options.deps
 * @param {import('pino').Logger} [options.log]
 * @returns {Promise<JanitorReport>}
 */
export async function runJanitor({
  services,
  paths,
  nodeId,
  now,
  apply,
  full = false,
  leader,
  lastFullAt = null,
  deps,
  log,
}) {
  const settings = await services.settings.get("janitor");
  const disk = await deps.diskUsage(paths.home);
  const level = pressureLevel(disk.usedPct, settings);
  const due = full || level > 0 || lastFullAt === null || now - lastFullAt >= FULL_EVERY_MS;
  /** @type {JanitorAction[]} */
  const actions = [];
  /**
   * @param {string} what
   * @param {string} path
   * @param {number} bytes
   * @param {boolean} done
   * @param {string} why
   */
  const note = (what, path, bytes, done, why) => {
    actions.push({ what, path, bytes, done: done && apply, note: why });
  };

  /** @type {JanitorReport['pruned']} */
  let pruned = null;
  if (due) {
    const busy = await deps.busyPaths();
    const idleMs = byLevel(settings.worktreeIdleHours, level) * HOUR;
    await cleanWorktrees({ services, paths, now, apply, busy, idleMs, git: deps.git, note });
    const retentionDays = Math.min(settings.logRetentionDays, byLevel(LOG_RETENTION_CAP_DAYS, level));
    await cleanJobDirs({ services, paths, now, apply, busy, idleMs, retentionDays, level, note });
    await cleanLogDir({ dir: paths.logs, now, apply, busy, retentionDays, level, note });
    if (settings.docker.enabled) await pruneDocker({ docker: deps.docker, level, apply, settings, note });
    if (leader) {
      pruned = await pruneTables({ services, now, apply, settings, note });
    }
  }
  const reclaimableBytes = actions.reduce((sum, action) => sum + (action.done || !apply ? action.bytes : 0), 0);
  const report = {
    at: now,
    nodeId,
    apply,
    level: LEVELS[level],
    disk: { path: paths.home, usedPct: disk.usedPct, freeBytes: disk.freeBytes },
    ranFull: due,
    lastFullAt: due && apply ? now : lastFullAt,
    actions,
    reclaimableBytes,
    pruned,
    alert: level > 0 ? `disk ${disk.usedPct}% used on ${nodeId}: janitor in ${LEVELS[level]} mode` : "",
  };
  log?.info(
    { apply, level: report.level, full: due, actions: actions.length, reclaimableBytes },
    "janitor pass finished",
  );
  return report;
}

/**
 * @typedef {(what: string, path: string, bytes: number, done: boolean, note: string) => void} Note
 */

/**
 * The git dir of each project's repository, by the name of its directory under worktrees/: the daemon's own clone for
 * a git project, the repository the folder sits in for a path project. Taken from the daemon's records, never from a
 * worktree, whose `.git` file and git dir an agent can rewrite.
 * @param {Services} services
 * @param {Paths} paths
 * @param {CommandRunner} git
 */
async function projectRepositories(services, paths, git) {
  /** @type {Map<string, string>} */
  const repos = new Map();
  const projects = await services.projects.list();
  for (const project of projects) {
    const name = basename(paths.worktree(project.name));
    if (project.sourceKind === "git") {
      repos.set(name, join(paths.repo(project.name), ".git"));
      continue;
    }
    const common = await git([...HARDENED_GIT, "rev-parse", "--path-format=absolute", "--git-common-dir"], {
      cwd: project.source,
    });
    if (common.code === 0 && common.stdout.trim()) repos.set(name, common.stdout.trim());
  }
  return repos;
}

/** @param {string} path */
async function isDirectory(path) {
  try {
    const info = await lstat(path);
    return info.isDirectory();
  } catch {
    return false;
  }
}

/**
 * Idle worktrees of finished jobs. An agent may have written their files and their git dirs, so git runs on them
 * without hooks or an fsmonitor and with the git dirs pinned, and the janitor deletes a clean worktree itself instead
 * of `git worktree remove`, which runs git inside it.
 * @param {{ services: Services, paths: Paths, now: number, apply: boolean, busy: Set<string>, idleMs: number,
 *   git: CommandRunner, note: Note }} options
 */
async function cleanWorktrees({ services, paths, now, apply, busy, idleMs, git, note }) {
  /** @type {Set<string>} */
  const commonDirs = new Set();
  const repos = await projectRepositories(services, paths, git);
  const projectDirs = await listDirs(paths.worktreesDir);
  for (const projectDir of projectDirs) {
    const clone = join(paths.reposDir, basename(projectDir), ".git");
    const cloned = await isDirectory(clone);
    const commonDir = repos.get(basename(projectDir)) ?? (cloned ? clone : null);
    const dirs = await listDirs(projectDir);
    for (const dir of dirs) {
      const active = await jobActive(services, paths, basename(dir));
      if (active) continue;
      if (inUse(dir, busy)) {
        note("worktree", dir, 0, false, "kept: a process uses it");
        continue;
      }
      const touched = await newestMtime(dir);
      const age = now - touched;
      if (age < idleMs) continue;
      const hours = Math.floor(age / HOUR);
      const size = await treeSize(dir);
      let gitFile;
      try {
        gitFile = await lstat(join(dir, ".git"));
      } catch {
        gitFile = null;
      }
      if (!gitFile?.isFile()) {
        if (apply) {
          try {
            await safeRemoveTree(dir, [paths.worktreesDir]);
          } catch (error) {
            note("worktree", dir, size, false, `kept: ${/** @type {Error} */ (error).message}`);
            continue;
          }
        }
        note("worktree", dir, size, true, `idle ${hours}h, not a git worktree`);
        continue;
      }
      if (!commonDir) {
        note("worktree", dir, size, false, "kept: its project and repository are gone");
        continue;
      }
      const gitDir = join(commonDir, "worktrees", basename(dir));
      const registered = await isDirectory(gitDir);
      if (!registered) {
        note("worktree", dir, size, false, "kept: its repository does not list it");
        continue;
      }
      const locked = await pathExists(join(gitDir, "locked"));
      if (locked) {
        note("worktree", dir, size, false, "kept: locked");
        continue;
      }
      const pinned = { cwd: dir, env: { GIT_DIR: gitDir, GIT_COMMON_DIR: commonDir, GIT_WORK_TREE: dir } };
      const dirty = await git([...HARDENED_GIT, "status", "--porcelain"], pinned);
      if (dirty.code !== 0 || dirty.stdout.trim()) {
        note("worktree", dir, size, false, dirty.code === 0 ? "kept: uncommitted changes" : "kept: git status failed");
        continue;
      }
      const refs = await git(
        [...HARDENED_GIT, "for-each-ref", "--count=1", "--contains", "HEAD", "refs/heads", "refs/remotes", "refs/tags"],
        pinned,
      );
      if (refs.code !== 0 || !refs.stdout.trim()) {
        note("worktree", dir, size, false, "kept: HEAD is on no branch or tag (unreferenced commits)");
        continue;
      }
      if (apply) {
        try {
          await safeRemoveTree(dir, [paths.worktreesDir]);
        } catch (error) {
          note("worktree", dir, size, false, `kept: ${/** @type {Error} */ (error).message}`);
          continue;
        }
        commonDirs.add(commonDir);
      }
      note("worktree", dir, size, true, `idle ${hours}h, clean, branch kept`);
    }
  }
  for (const commonDir of commonDirs) {
    await git([...HARDENED_GIT, "worktree", "prune"], { env: { GIT_DIR: commonDir, GIT_COMMON_DIR: commonDir } });
  }
}

/**
 * Scratch directories of finished jobs, and their logs: gzip when idle, delete after the retention. The prompt, the
 * result and status.json are kept (the dashboard and the orchestrator read them).
 * @param {{ services: Services, paths: Paths, now: number, apply: boolean, busy: Set<string>, idleMs: number,
 *   retentionDays: number, level: number, note: Note }} options
 */
async function cleanJobDirs({ services, paths, now, apply, busy, idleMs, retentionDays, level, note }) {
  const jobDirs = await listDirs(paths.jobsDir);
  for (const dir of jobDirs) {
    const active = await jobActive(services, paths, basename(dir));
    if (active) continue;
    const scratch = join(dir, "scratch");
    let scratchInfo;
    try {
      scratchInfo = await lstat(scratch);
    } catch {
      scratchInfo = null;
    }
    if (scratchInfo?.isDirectory()) {
      if (inUse(scratch, busy)) {
        note("scratch", scratch, 0, false, "kept: a process uses it");
      } else {
        const touched = await newestMtime(scratch);
        const age = now - touched;
        if (age >= idleMs) {
          const size = await treeSize(scratch);
          let done = true;
          if (apply) {
            try {
              await safeRemoveTree(scratch, [paths.jobsDir]);
            } catch (error) {
              note("scratch", scratch, size, false, `kept: ${/** @type {Error} */ (error).message}`);
              done = false;
            }
          }
          if (done) note("scratch", scratch, size, true, `idle ${Math.floor(age / HOUR)}h`);
        }
      }
    }
    const files = JOB_LOG_FILES.flatMap((name) => [join(dir, name), join(dir, `${name}.gz`)]);
    await cleanFiles({ files, now, apply, busy, retentionDays, level, note });
  }
}

/**
 * @param {{ dir: string, now: number, apply: boolean, busy: Set<string>, retentionDays: number, level: number,
 *   note: Note }} options
 */
async function cleanLogDir({ dir, now, apply, busy, retentionDays, level, note }) {
  let names;
  try {
    names = await readdir(dir);
  } catch (error) {
    if (isNotFound(error)) return;
    throw error;
  }
  const files = names.filter((name) => /\.(?:log|jsonl)(?:\.gz)?$/.test(name)).map((name) => join(dir, name));
  await cleanFiles({ files, now, apply, busy, retentionDays, level, note });
}

/**
 * @param {{ files: string[], now: number, apply: boolean, busy: Set<string>, retentionDays: number, level: number,
 *   note: Note }} options
 */
async function cleanFiles({ files, now, apply, busy, retentionDays, level, note }) {
  const gzipMs = byLevel(LOG_GZIP_HOURS, level) * HOUR;
  const deleteMs = retentionDays * DAY;
  for (const file of files) {
    let info;
    try {
      info = await lstat(file);
    } catch {
      continue;
    }
    if (!info.isFile() || busy.has(file)) continue;
    const age = now - info.mtimeMs;
    if (age > deleteMs) {
      if (apply) await rm(file, { force: true });
      note("log", file, info.size, true, `older than ${retentionDays}d`);
    } else if (!file.endsWith(".gz") && age > gzipMs && info.size > GZIP_MIN_BYTES) {
      let done = true;
      if (apply) {
        try {
          await gzipFile(file);
        } catch (error) {
          note("log-gzip", file, 0, false, `kept: ${/** @type {Error} */ (error).message}`);
          done = false;
        }
      }
      if (done) note("log-gzip", file, Math.round(info.size * 0.85), true, `idle ${Math.floor(age / HOUR)}h`);
    }
  }
}

/**
 * Stopped containers, dangling (critical: all unused) images, build cache capped by size, anonymous volumes under
 * pressure. Named volumes are never pruned.
 * @param {{ docker: CommandRunner, level: number, apply: boolean, settings: { docker: { buildCacheMaxGb: number } },
 *   note: Note }} options
 */
async function pruneDocker({ docker, level, apply, settings, note }) {
  const ageHours = byLevel(DOCKER_AGE_HOURS, level);
  const cacheGb =
    level === 0 ? settings.docker.buildCacheMaxGb : level === 1 ? Math.min(3, settings.docker.buildCacheMaxGb) : 0;
  /** @type {[string, string[], string[] | null][]} */
  const steps = [
    ["containers", ["container", "prune", "-f", "--filter", `until=${ageHours}h`], null],
    ["images", ["image", "prune", "-f", ...(level === 2 ? ["-a"] : []), "--filter", `until=${ageHours}h`], null],
    [
      "build-cache",
      ["builder", "prune", "-f", ...(cacheGb > 0 ? ["--max-used-space", `${cacheGb}GB`] : [])],
      cacheGb > 0 ? ["builder", "prune", "-f", "--keep-storage", `${cacheGb}GB`] : null,
    ],
  ];
  if (level >= 1) steps.push(["anonymous-volumes", ["volume", "prune", "-f"], null]);
  for (const [what, args, fallback] of steps) {
    if (!apply) {
      note(`docker-${what}`, "docker", 0, false, `would run: docker ${args.join(" ")}`);
      continue;
    }
    let result = await docker(args, { timeoutMs: 900_000 });
    // Docker releases before buildx 0.17 only know --keep-storage.
    if (result.code !== 0 && fallback && /unknown flag/.test(result.stderr)) {
      result = await docker(fallback, { timeoutMs: 900_000 });
    }
    const reclaimed = [...result.stdout.matchAll(/Total(?: reclaimed space)?:\s*([0-9.]+\s?[kKMGT]?B)/g)].at(-1)?.[1];
    note(`docker-${what}`, "docker", 0, result.code === 0, reclaimed ?? result.stderr.trim().slice(-120));
  }
}

/**
 * @param {{ services: Services, now: number, apply: boolean, settings: { eventRetentionDays: number,
 *   sampleRetentionDays: number, auditRetentionDays: number }, note: Note }} options
 */
async function pruneTables({ services, now, apply, settings, note }) {
  const cutoffs = {
    events: now - settings.eventRetentionDays * DAY,
    samples: now - settings.sampleRetentionDays * DAY,
    audit: now - settings.auditRetentionDays * DAY,
  };
  if (!apply) {
    note("events", "events", 0, false, `would delete events older than ${settings.eventRetentionDays}d`);
    note("samples", "samples", 0, false, `would delete samples older than ${settings.sampleRetentionDays}d`);
    note("audit", "audit", 0, false, `would delete audit rows older than ${settings.auditRetentionDays}d`);
    return { events: null, samples: null, audit: null };
  }
  const events = await services.eventsLog.prune(cutoffs.events);
  const samples = await services.samples.prune(cutoffs.samples);
  const audit = await services.audit.prune(cutoffs.audit);
  note("events", "events", 0, true, `${events} rows older than ${settings.eventRetentionDays}d`);
  note("samples", "samples", 0, true, `${samples} rows older than ${settings.sampleRetentionDays}d`);
  note("audit", "audit", 0, true, `${audit} rows older than ${settings.auditRetentionDays}d`);
  return { events, samples, audit };
}
