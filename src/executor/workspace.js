import { mkdir, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

import { VespiaryError } from "../core/errors.js";
import { pathExists, writeFileAtomic } from "../core/fs.js";
import { createKeyedLocks } from "../core/schedule.js";
import { chmodNoFollow, readTextFile, shareTree } from "./files.js";
import { git, gitTry } from "./git.js";

/** @import { Paths } from '../core/paths.js' */
/** @import { Project } from '../services/projects.js' */
/** @import { Job } from '../services/job-model.js' */
/** @import { GitOptions } from './git.js' */

/**
 * @typedef {object} Workspace
 * @property {string} cwd                 where the agent runs
 * @property {string} root                the worktree's top level (cwd is below it for a folder inside a repository)
 * @property {boolean} isGit
 * @property {boolean} remote             a clone of a remote (git project), not the operator's own folder
 * @property {string | null} repoDir      the shared clone (git) or the repository's top level (path)
 * @property {string | null} commonDir    shared git dir every worktree writes objects into
 * @property {string | null} gitDir       the worktree's own git dir (`<commonDir>/worktrees/<name>`)
 * @property {string | null} branch       null for detached (ro) worktrees and plain folders
 * @property {string | null} baseCommit
 * @property {boolean} created           false when an earlier attempt's worktree was reused
 */

/**
 * @typedef {object} GuardSnapshot
 * @property {[string, string][]} config   protected keys of the shared repository config, in file order
 * @property {boolean} shallow
 */

/** Keys a job must never change in the shared repository config (legacy `codex_run_inner.sh` guard). */
export const PROTECTED_CONFIG = /^(user|core|remote|commit)\./;

const DEFAULT_BRANCH_PREFIX = "vespiary/";
const FALLBACK_BRANCH_PREFIX = "vespiary-";

/** Error a job cannot recover from by retrying (bad project, missing branch, ...). */
export class PermanentJobError extends VespiaryError {
  /** @param {string} message */
  constructor(message) {
    super("E_INVALID", message);
    this.name = "PermanentJobError";
  }
}

/**
 * Parses `git config --get-regexp` output ("key value" lines, the value may hold spaces).
 * @param {string | null} output
 * @returns {[string, string][]}
 */
export function parseConfigList(output) {
  if (!output) return [];
  return output
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const space = line.indexOf(" ");
      return space === -1 ? [line, ""] : [line.slice(0, space), line.slice(space + 1)];
    });
}

/**
 * Refs on the path of `branch`: git keeps refs as files, so `a/b` cannot exist next to a branch `a` or below `a/b/`.
 * @param {string} branch
 * @returns {string[]} the branch's proper prefixes (`a`, `a/b` for `a/b/c`)
 */
function branchParents(branch) {
  const parts = branch.split("/");
  return parts.slice(0, -1).map((_, index) => parts.slice(0, index + 1).join("/"));
}

/**
 * Isolated, a job may run on the operator's own repository only if the agent user cannot change what git executes.
 * @param {string} commonDir
 */
async function assertLockedDown(commonDir) {
  const writable = [];
  for (const name of ["config", "hooks", "info"]) {
    const info = await stat(join(commonDir, name)).catch(() => null);
    if (info && info.mode & 0o022) writable.push(name);
  }
  const dir = await stat(commonDir);
  if (dir.mode & 0o022 && !(dir.mode & 0o1000)) writable.push(".");
  if (writable.length > 0) {
    throw new PermanentJobError(
      `${commonDir} lets other users change ${writable.join(", ")}: with executor.agentUser, a project folder's ` +
        "git config, hooks and info must be writable by its owner only (and the git dir sticky if group-writable)",
    );
  }
}

/** @param {string} folder */
function plainFolder(folder) {
  return {
    cwd: folder,
    root: folder,
    isGit: false,
    remote: false,
    repoDir: folder,
    commonDir: null,
    gitDir: null,
    branch: null,
    baseCommit: null,
    created: false,
  };
}

/**
 * git options for commands the daemon runs where an agent can write: no hooks, no fsmonitor command.
 */
export const HARDENED_GIT = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false"];

/**
 * @param {{ paths: Paths, env: Record<string, string>, log: import('pino').Logger, isolated?: boolean }} deps
 *   `env` is the git environment (see `gitEnv`). `isolated`: agents run as another user and can write the shared
 *   repositories and worktrees, so the daemon's own git commands never run hooks or an fsmonitor, and never trust
 *   what a worktree's `.git` file or a `commondir` file point at.
 */
export function createWorkspaceManager({ paths, env, log, isolated = false }) {
  const locks = createKeyedLocks();
  const prefix = isolated ? HARDENED_GIT : [];
  /**
   * The git dir of each repository the daemon runs git in, by its directory. Isolated, an agent can add files to it
   * (it is group-writable, if sticky), and a `commondir` there would point the daemon's git at a repository the agent
   * controls: commands in the repository's own directory run with the git dir pinned.
   * @type {Map<string, string>}
   */
  const gitDirs = new Map();

  /**
   * @param {string} repoDir
   * @param {number} [timeoutMs]
   * @returns {GitOptions}
   */
  const at = (repoDir, timeoutMs) => {
    const gitDir = gitDirs.get(repoDir);
    const pinned = isolated && gitDir ? { ...env, GIT_DIR: gitDir, GIT_COMMON_DIR: gitDir } : env;
    return { cwd: repoDir, env: pinned, ...(timeoutMs ? { timeoutMs } : {}) };
  };

  /**
   * @param {string[]} args
   * @param {GitOptions} options
   */
  const run = (args, options) => git([...prefix, ...args], options);

  /**
   * @param {string[]} args
   * @param {GitOptions} options
   */
  const probe = (args, options) => gitTry([...prefix, ...args], options);

  /**
   * The environment for git commands in a worktree. Isolated, the git dirs are pinned: the agent can rewrite the
   * worktree's `.git` file and its `commondir`, which would point the daemon's git at a repository it controls.
   * @param {Pick<Workspace, 'root' | 'commonDir' | 'gitDir'>} workspace
   * @param {Record<string, string>} [base]
   * @returns {Record<string, string>}
   */
  const worktreeEnv = (workspace, base = env) =>
    isolated && workspace.gitDir && workspace.commonDir
      ? { ...base, GIT_DIR: workspace.gitDir, GIT_COMMON_DIR: workspace.commonDir, GIT_WORK_TREE: workspace.root }
      : base;

  /** @param {string} dir */
  const commonDirOf = async (dir) => {
    const out = await run(["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: dir, env });
    return out.trim();
  };

  /**
   * @param {string} repoDir
   * @param {string} candidate
   */
  const resolveCommit = async (repoDir, candidate) => {
    const out = await probe(["rev-parse", "--verify", "--quiet", `${candidate}^{commit}`], at(repoDir));
    return out?.trim() || null;
  };

  /**
   * Isolated, agents write objects and refs into the shared clone but must not change its config, hooks or info
   * (attributes): those are what git executes. The clone's git dir is sticky, so its daemon-owned files cannot be
   * replaced either. A clone made before isolation was turned on is opened to the group once.
   * @param {string} commonDir
   */
  const lockDown = async (commonDir) => {
    const shared = await probe(["config", "-f", join(commonDir, "config"), "core.sharedRepository"], { env });
    if (shared?.trim() !== "group") {
      await run(["config", "-f", join(commonDir, "config"), "core.sharedRepository", "group"], { env });
      await shareTree(commonDir);
    }
    await chmodNoFollow(commonDir, 0o3770);
    await chmodNoFollow(join(commonDir, "config"), 0o640);
    for (const dir of ["hooks", "info"]) await chmodNoFollow(join(commonDir, dir), 0o750);
  };

  /**
   * @param {Project} project
   * @returns {Promise<string>}
   */
  const syncClone = async (project) => {
    const repoDir = paths.repo(project.name);
    gitDirs.set(repoDir, join(repoDir, ".git"));
    const cloned = await pathExists(join(repoDir, ".git"));
    // Isolated, the clone's own directory is not the group's, before git runs in it: an agent could swap its `.git`
    // for one it wrote.
    if (cloned && isolated) await chmodNoFollow(repoDir, 0o750);
    if (!cloned) {
      await mkdirShared(dirname(repoDir));
      // Blobless and without a checkout: worktrees fetch the blobs they need, the shared clone stays small.
      await run(
        [
          "clone",
          "--filter=blob:none",
          "--no-checkout",
          ...(isolated ? ["--config", "core.sharedRepository=group"] : []),
          "--",
          project.source,
          repoDir,
        ],
        { env, timeoutMs: 30 * 60_000 },
      );
      if (isolated) await chmodNoFollow(repoDir, 0o750);
    } else {
      const url = await probe(["remote", "get-url", "origin"], at(repoDir));
      if (url !== null && url.trim() !== project.source) {
        await run(["remote", "set-url", "origin", project.source], at(repoDir));
      }
      await run(["fetch", "--prune", "origin"], at(repoDir, 15 * 60_000));
    }
    if (isolated) await lockDown(join(repoDir, ".git"));
    return repoDir;
  };

  /** @param {string} dir */
  const mkdirShared = async (dir) => {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    if (isolated) await chmodNoFollow(dir, 0o710);
  };

  /**
   * @param {string} repoDir
   * @param {string | null} baseRef
   * @param {boolean} remote
   */
  const resolveBase = async (repoDir, baseRef, remote) => {
    const candidates = baseRef
      ? remote
        ? [`refs/remotes/origin/${baseRef}`, baseRef]
        : [`refs/heads/${baseRef}`, baseRef]
      : remote
        ? ["refs/remotes/origin/HEAD", "HEAD"]
        : ["HEAD"];
    for (const candidate of candidates) {
      const commit = await resolveCommit(repoDir, candidate);
      if (commit) return commit;
    }
    throw new PermanentJobError(`base ref ${baseRef ?? "HEAD"} not found in ${repoDir}`);
  };

  /**
   * The existing ref that keeps `branch` from being created, or null.
   * @param {string} repoDir
   * @param {string} branch
   * @param {boolean} remote
   */
  const branchConflict = async (repoDir, branch, remote) => {
    const namespaces = remote ? ["refs/heads", "refs/remotes/origin"] : ["refs/heads"];
    for (const namespace of namespaces) {
      for (const parent of branchParents(branch)) {
        const found = await resolveCommit(repoDir, `${namespace}/${parent}`);
        if (found) return `${namespace}/${parent}`;
      }
      const below = await probe(
        ["for-each-ref", "--count=1", "--format=%(refname)", `${namespace}/${branch}/`],
        at(repoDir),
      );
      if (below?.trim()) return below.trim();
    }
    return null;
  };

  /**
   * The job's branch: its own, else `vespiary/<id>`, or `vespiary-<id>` when a branch named `vespiary` exists.
   * @param {Job} job
   * @param {string} repoDir
   * @param {boolean} remote
   */
  const chooseBranch = async (job, repoDir, remote) => {
    const wanted = job.branch ?? `${DEFAULT_BRANCH_PREFIX}${job.id}`;
    const conflict = await branchConflict(repoDir, wanted, remote);
    if (!conflict) return wanted;
    if (job.branch) {
      throw new PermanentJobError(`branch ${wanted} cannot be created next to ${conflict}: pick another --branch`);
    }
    const fallback = `${FALLBACK_BRANCH_PREFIX}${job.id}`;
    const other = await branchConflict(repoDir, fallback, remote);
    if (other) throw new PermanentJobError(`neither ${wanted} nor ${fallback} can be created (${conflict}, ${other})`);
    log.info({ jobId: job.id, conflict, branch: fallback }, "default job branch name is taken; using another");
    return fallback;
  };

  /**
   * @param {Job} job
   * @param {string} repoDir
   * @param {string} worktree
   * @param {boolean} remote
   * @param {string} commonDir
   * @returns {Promise<{ branch: string | null, baseCommit: string, created: boolean, gitDir: string }>}
   */
  const addWorktree = async (job, repoDir, worktree, remote, commonDir) => {
    const baseCommit = await resolveBase(repoDir, job.baseRef, remote);
    const gitDir = join(commonDir, "worktrees", basename(worktree));
    const existing = await pathExists(join(worktree, ".git"));
    if (existing) {
      const branch = await probe(["symbolic-ref", "--quiet", "--short", "HEAD"], {
        cwd: worktree,
        env: worktreeEnv({ root: worktree, commonDir, gitDir }),
      });
      return { branch: branch?.trim() || null, baseCommit, created: false, gitDir };
    }
    await mkdirShared(dirname(worktree));
    // A worktree directory deleted by hand leaves a stale registration that blocks `worktree add`.
    await probe(["worktree", "prune"], at(repoDir));
    if (job.mode === "ro") {
      await run(["worktree", "add", "--detach", worktree, baseCommit], at(repoDir, 15 * 60_000));
      return { branch: null, baseCommit, created: true, gitDir };
    }
    const branch = await chooseBranch(job, repoDir, remote);
    const local = await resolveCommit(repoDir, `refs/heads/${branch}`);
    let upstream = null;
    if (remote) upstream = await resolveCommit(repoDir, `refs/remotes/origin/${branch}`);
    const args = local
      ? ["worktree", "add", worktree, branch]
      : ["worktree", "add", "-b", branch, worktree, upstream ? `refs/remotes/origin/${branch}` : baseCommit];
    await run(args, at(repoDir, 15 * 60_000));
    return { branch, baseCommit, created: true, gitDir };
  };

  /**
   * Where a path project lives in git: its repository's top level and the folder below it, or null when it is a
   * plain folder (not in a repository, or not tracked by the one it sits in).
   * @param {string} folder
   */
  const locate = async (folder) => {
    const location = await probe(["rev-parse", "--show-toplevel", "--show-prefix"], { cwd: folder, env });
    if (location === null) return null;
    const [toplevel = "", below = ""] = location.split("\n");
    if (!toplevel) return null;
    const subdir = below.replace(/\/$/, "");
    if (subdir) {
      const tracked = await probe(["rev-parse", "--verify", "--quiet", `HEAD:${subdir}`], { cwd: toplevel, env });
      if (!tracked?.trim()) return null;
    }
    return { toplevel, subdir };
  };

  return {
    /**
     * Clone or fetch, then add (or reuse) the job's worktree.
     * @param {Job} job
     * @param {Project} project
     * @returns {Promise<Workspace>}
     */
    prepare(job, project) {
      return locks.run(project.id, async () => {
        if (project.sourceKind === "git") {
          const repoDir = await syncClone(project);
          const worktree = paths.worktree(project.name, job.id);
          const commonDir = join(repoDir, ".git");
          const added = await addWorktree(job, repoDir, worktree, true, commonDir);
          return { cwd: worktree, root: worktree, isGit: true, remote: true, repoDir, commonDir, ...added };
        }
        const folderExists = await pathExists(project.source);
        if (!folderExists) throw new PermanentJobError(`project folder ${project.source} is missing`);
        const location = await locate(project.source);
        if (!location) {
          if (job.mode === "rw") {
            throw new PermanentJobError(
              `project ${project.name} is a plain folder, not a git repository: only read-only jobs can run there`,
            );
          }
          return plainFolder(project.source);
        }
        const commonDir = await commonDirOf(location.toplevel);
        if (isolated) await assertLockedDown(commonDir);
        if (commonDir === join(location.toplevel, ".git")) gitDirs.set(location.toplevel, commonDir);
        const worktree = paths.worktree(project.name, job.id);
        const added = await addWorktree(job, location.toplevel, worktree, false, commonDir);
        const cwd = location.subdir ? join(worktree, location.subdir) : worktree;
        const cwdExists = await pathExists(cwd);
        if (!cwdExists) {
          throw new PermanentJobError(`${location.subdir} does not exist at ${job.baseRef ?? "HEAD"}`);
        }
        return { cwd, root: worktree, isGit: true, remote: false, repoDir: location.toplevel, commonDir, ...added };
      });
    },

    /**
     * @param {string | null} commonDir
     * @returns {Promise<GuardSnapshot | null>}
     */
    async snapshot(commonDir) {
      if (!commonDir) return null;
      const out = await probe(["config", "-f", join(commonDir, "config"), "--get-regexp", PROTECTED_CONFIG.source], {
        env,
      });
      const shallow = await pathExists(join(commonDir, "shallow"));
      return { config: parseConfigList(out), shallow };
    },

    /**
     * Restores what a job changed in the shared repository: protected config keys (a test that ran `git config` with an
     * inherited GIT_DIR) and full history (a shallow fetch through the shared object store). Copies of the polluted
     * files are kept in `evidenceDir`.
     * @param {{ commonDir: string | null, snapshot: GuardSnapshot | null, evidenceDir: string, remote: boolean }} input
     * @returns {Promise<string[]>} what was found and repaired
     */
    async repair(input) {
      const { commonDir, snapshot } = input;
      if (!commonDir || !snapshot) return [];
      /** @type {string[]} */
      const findings = [];
      const configFile = join(commonDir, "config");
      const out = await probe(["config", "-f", configFile, "--get-regexp", PROTECTED_CONFIG.source], { env });
      const current = parseConfigList(out);
      if (JSON.stringify(current) !== JSON.stringify(snapshot.config)) {
        const polluted = await readTextFile(configFile);
        await writeFileAtomic(join(input.evidenceDir, "git-config.polluted"), polluted ?? "");
        for (const key of new Set(current.map(([name]) => name))) {
          await probe(["config", "-f", configFile, "--unset-all", key], { env });
        }
        for (const [key, value] of snapshot.config) {
          await run(["config", "-f", configFile, "--add", key, value], { env });
        }
        findings.push("the shared repository config was changed by this job and has been restored");
        log.warn({ commonDir }, "job changed the shared git config; restored");
      }
      const shallowFile = join(commonDir, "shallow");
      const shallowNow = await pathExists(shallowFile);
      if (!snapshot.shallow && shallowNow) {
        const shallow = await readTextFile(shallowFile);
        await writeFileAtomic(join(input.evidenceDir, "shallow.polluted"), shallow ?? "");
        if (input.remote) {
          const fixed = await probe(["fetch", "--quiet", "--unshallow", "origin"], at(dirname(commonDir), 30 * 60_000));
          findings.push(
            fixed === null
              ? "the shared repository was made shallow by this job and could not be restored (git fetch --unshallow failed)"
              : "the shared repository was made shallow by this job and full history has been restored",
          );
        } else {
          findings.push("the project repository was made shallow by this job: run git fetch --unshallow there");
        }
        log.warn({ commonDir }, "job made the shared repository shallow");
      }
      return findings;
    },

    /**
     * Commits what the agent left uncommitted and pushes the branch when asked.
     * @param {{ workspace: Workspace, job: Job, push: boolean, gitUser: { name: string, email: string | null },
     *   signing: [string, string][] | null, pushEnv: Record<string, string> }} input   signing: git config pairs
     * @returns {Promise<{ commit: string | null, commits: number, committed: boolean, pushed: boolean,
     *   error: string | null }>}
     */
    async finalize(input) {
      const { workspace, job } = input;
      /** @type {{ commit: string | null, commits: number, committed: boolean, pushed: boolean, error: string | null }} */
      const out = { commit: null, commits: 0, committed: false, pushed: false, error: null };
      if (!workspace.isGit || !workspace.branch) return out;
      const cwd = workspace.root;
      const gitEnvironment = worktreeEnv(workspace);
      try {
        const status = await run(["status", "--porcelain"], { cwd, env: gitEnvironment });
        if (status.trim()) {
          await run(["add", "-A"], { cwd, env: gitEnvironment });
          const identity = [
            "-c",
            `user.name=${input.gitUser.name}`,
            "-c",
            `user.email=${input.gitUser.email ?? "vespiary@localhost"}`,
          ];
          const signing = (input.signing ?? []).flatMap(([key, value]) => ["-c", `${key}=${value}`]);
          await run([...identity, ...signing, "commit", "--quiet", "-m", `${job.title}\n\nVespiary-Job: ${job.id}`], {
            cwd,
            env: gitEnvironment,
            timeoutMs: 5 * 60_000,
          });
          out.committed = true;
        }
        const head = await run(["rev-parse", "HEAD"], { cwd, env: gitEnvironment });
        out.commit = head.trim();
        if (workspace.baseCommit) {
          const ahead = await run(["rev-list", "--count", `${workspace.baseCommit}..HEAD`], {
            cwd,
            env: gitEnvironment,
          });
          out.commits = Number(ahead.trim()) || 0;
        }
        if (input.push && out.commits > 0) {
          const remote = await probe(["remote", "get-url", "origin"], { cwd, env: gitEnvironment });
          if (remote === null) {
            out.error = "push skipped: the repository has no origin remote";
          } else {
            await run(["push", "--quiet", "--set-upstream", "origin", `HEAD:refs/heads/${workspace.branch}`], {
              cwd,
              env: worktreeEnv(workspace, input.pushEnv),
              timeoutMs: 10 * 60_000,
            });
            out.pushed = true;
          }
        }
      } catch (error) {
        out.error = /** @type {Error} */ (error).message;
      }
      return out;
    },
  };
}

/** @typedef {ReturnType<typeof createWorkspaceManager>} WorkspaceManager */
