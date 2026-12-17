import { basename, join } from 'node:path';

import { HOUR_MS } from '#core/constants.mjs';
import { pathExists } from '#core/fs.mjs';
import { HARDENED_GIT } from '#executor/constants.mjs';

import {
  inUse,
  isDirectory,
  listDirs,
  lstatOrNull,
  newestMtime,
  safeRemoveTree,
  treeSize,
} from './files.mjs';
import { jobActive, keep, perform } from './utils.mjs';

/** @import { CommandRunner, JanitorPass } from './types.d.ts' */

/**
 * The git dir of each project's repository, by the name of its directory under
 * worktrees/: the daemon's own clone for a git project, the repository the
 * folder sits in for a path project. Taken from the daemon's records, never
 * from a worktree, whose `.git` file and git dir an agent can rewrite.
 *
 * @param {JanitorPass} pass - The running pass
 * @param {CommandRunner} git - Runs git
 * @returns {Promise<Map<string, string>>} Git dirs by worktree directory name
 */
const projectRepositories = async ({ services, paths }, git) => {
  /** @type {Map<string, string>} */
  const repos = new Map();
  const projects = await services.projects.list();
  for (const project of projects) {
    const name = basename(paths.worktree(project.name));
    // File projects work in the snapshot repository in repos/, like clones.
    if (project.sourceKind !== 'path') {
      repos.set(name, join(paths.repo(project.name), '.git'));
      continue;
    }

    const common = await git(
      [
        ...HARDENED_GIT,
        'rev-parse',
        '--path-format=absolute',
        '--git-common-dir',
      ],
      { cwd: project.source }
    );
    if (common.code === 0 && common.stdout.trim()) {
      repos.set(name, common.stdout.trim());
    }
  }

  return repos;
};

/**
 * The git dir a project's worktrees belong to: the project's repository, else a
 * clone left in repos/.
 *
 * @param {JanitorPass} pass - The running pass
 * @param {string} projectDir - The project's directory under worktrees/
 * @param {Map<string, string>} repos - Git dirs by worktree directory name
 * @returns {Promise<string | null>} The git dir, or null when the project and
 * its clone are gone
 */
const commonDirOf = async ({ paths }, projectDir, repos) => {
  const known = repos.get(basename(projectDir));
  if (known) {
    return known;
  }

  const clone = join(paths.reposDir, basename(projectDir), '.git');
  const cloned = await isDirectory(clone);

  return cloned ? clone : null;
};

/**
 * Why a registered worktree must stay, asking git with its git dirs pinned: it
 * is not registered, locked, dirty, or its HEAD is on no branch or tag.
 *
 * @param {object} worktree - The worktree
 * @param {string} worktree.dir - Its directory
 * @param {string} worktree.commonDir - Its repository's git dir
 * @param {CommandRunner} git - Runs git
 * @returns {Promise<string | null>} The reason to keep it, or null when it may
 * go
 */
const keepReason = async ({ dir, commonDir }, git) => {
  const gitDir = join(commonDir, 'worktrees', basename(dir));
  const registered = await isDirectory(gitDir);
  if (!registered) {
    return 'kept: its repository does not list it';
  }

  const locked = await pathExists(join(gitDir, 'locked'));
  if (locked) {
    return 'kept: locked';
  }

  const pinned = {
    cwd: dir,
    env: { GIT_DIR: gitDir, GIT_COMMON_DIR: commonDir, GIT_WORK_TREE: dir },
  };
  const status = await git([...HARDENED_GIT, 'status', '--porcelain'], pinned);
  if (status.code !== 0) {
    return 'kept: git status failed';
  }

  if (status.stdout.trim()) {
    return 'kept: uncommitted changes';
  }

  const refs = await git(
    [
      ...HARDENED_GIT,
      'for-each-ref',
      '--count=1',
      '--contains',
      'HEAD',
      'refs/heads',
      'refs/remotes',
      'refs/tags',
    ],
    pinned
  );

  return refs.code !== 0 || !refs.stdout.trim()
    ? 'kept: HEAD is on no branch or tag (unreferenced commits)'
    : null;
};

/**
 * How long ago anything in a worktree changed, or null when it is not idle yet
 * or a job may still use it.
 *
 * @param {JanitorPass} pass - The running pass
 * @param {string} dir - The worktree
 * @returns {Promise<number | null>} Its idle time in ms
 */
const idleFor = async (pass, dir) => {
  const active = await jobActive(pass, basename(dir));
  if (active) {
    return null;
  }

  if (inUse(dir, pass.busy)) {
    keep(pass, {
      what: 'worktree',
      path: dir,
      bytes: 0,
      note: 'kept: a process uses it',
    });

    return null;
  }

  const touched = await newestMtime(dir);
  const age = pass.now - touched;

  return age < pass.idleMs ? null : age;
};

/**
 * Removes one idle worktree of a finished job when it is safe to.
 *
 * @param {JanitorPass} pass - The running pass
 * @param {{ dir: string, commonDir: string | null }} worktree - The worktree
 * and its repository's git dir
 * @param {CommandRunner} git - Runs git
 * @returns {Promise<boolean>} True when a registered worktree was deleted, so
 * its repository needs a prune
 */
const cleanWorktree = async (pass, { dir, commonDir }, git) => {
  const age = await idleFor(pass, dir);
  if (age === null) {
    return false;
  }

  const hours = Math.floor(age / HOUR_MS);
  const size = await treeSize(dir);
  const entry = { what: 'worktree', path: dir, bytes: size };
  /** @returns {Promise<void>} */
  const remove = () => safeRemoveTree(dir, [pass.paths.worktreesDir]);
  const gitFile = await lstatOrNull(join(dir, '.git'));
  if (!gitFile?.isFile()) {
    await perform(
      pass,
      { ...entry, note: `idle ${hours}h, not a git worktree` },
      remove
    );

    return false;
  }

  if (!commonDir) {
    keep(pass, { ...entry, note: 'kept: its project and repository are gone' });

    return false;
  }

  const reason = await keepReason({ dir, commonDir }, git);
  if (reason) {
    keep(pass, { ...entry, note: reason });

    return false;
  }

  const removed = await perform(
    pass,
    { ...entry, note: `idle ${hours}h, clean, branch kept` },
    remove
  );

  return removed && pass.apply;
};

/**
 * Idle worktrees of finished jobs. An agent may have written their files and
 * their git dirs, so git runs on them without hooks or an fsmonitor and with
 * the git dirs pinned, and the janitor deletes a clean worktree itself instead
 * of `git worktree remove`, which runs git inside it.
 *
 * @param {JanitorPass} pass - The running pass
 * @param {CommandRunner} git - Runs git
 * @returns {Promise<void>}
 */
export const cleanWorktrees = async (pass, git) => {
  /** @type {Set<string>} */
  const pruned = new Set();
  const repos = await projectRepositories(pass, git);
  const projectDirs = await listDirs(pass.paths.worktreesDir);
  for (const projectDir of projectDirs) {
    const commonDir = await commonDirOf(pass, projectDir, repos);
    const dirs = await listDirs(projectDir);
    for (const dir of dirs) {
      const removed = await cleanWorktree(pass, { dir, commonDir }, git);
      if (removed && commonDir) {
        pruned.add(commonDir);
      }
    }
  }

  for (const commonDir of pruned) {
    await git([...HARDENED_GIT, 'worktree', 'prune'], {
      env: { GIT_DIR: commonDir, GIT_COMMON_DIR: commonDir },
    });
  }
};
