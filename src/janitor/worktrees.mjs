import { rm } from 'node:fs/promises';
import { basename, join } from 'node:path';

import { HOUR_MS } from '#core/constants.mjs';
import { conflict } from '#core/errors.mjs';
import { pathExists } from '#core/file-entry.mjs';
import { lstatOrNull } from '#core/fs.mjs';
import { checkoutBaseFile } from '#executor/checkout-base.mjs';
import { dropGone, dropNew, isOwnList } from '#executor/checkout-list.mjs';
import { isUnfinished } from '#executor/checkouts.mjs';
import { HARDENED_GIT } from '#executor/constants.mjs';
import { hasJail } from '#executor/git-jail/index.mjs';
import { assertLockedDown } from '#executor/repo-guard.mjs';

import { keep, perform } from './actions.mjs';
import {
  inUse,
  isDirectory,
  listDirs,
  newestMtime,
  safeRemoveTree,
  treeSize,
} from './files.mjs';
import { jobActive } from './job-status.mjs';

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
 * Whether a submodule is checked out in a worktree. An agent can write the
 * config of its repository, which names programs, so git never looks in there.
 *
 * @param {string} dir - The worktree
 * @param {Parameters<CommandRunner>[1]} pinned - How to run git on it
 * @param {CommandRunner} git - Runs git
 * @returns {Promise<boolean>} True also when git cannot tell
 */
const hasSubmodule = async (dir, pinned, git) => {
  const tree = await git(
    [...HARDENED_GIT, 'ls-tree', '-r', '-d', '-z', 'HEAD'],
    pinned
  );
  for (const entry of tree.stdout.split('\0')) {
    if (entry.startsWith('160000 ')) {
      const path = entry.slice(entry.indexOf('\t') + 1);
      const repository = await lstatOrNull(join(dir, path, '.git'));
      // A name that is not UTF-8 is not the one on disk.
      if (repository || path.includes('\uFFFD')) {
        return true;
      }
    }
  }

  return tree.code !== 0;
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
 * Why git may not run on a repository's worktrees: with a separate agent user,
 * an agent could set what it runs there.
 *
 * @param {JanitorPass} pass - The running pass
 * @param {string} commonDir - The repository's git dir
 * @param {CommandRunner} git - Runs git
 * @returns {Promise<string | null>} The reason, or null when it may
 */
const refusal = async ({ isolated }, commonDir, git) => {
  if (!isolated) {
    return null;
  }

  const context = {
    env: {},
    /**
     * @param {string[]} args - git's arguments
     * @returns {Promise<string | null>}
     * Git output, or null when the command fails.
     */
    probe: async args => {
      const { code, stdout } = await git([...HARDENED_GIT, ...args]);

      return code === 0 ? stdout : null;
    },
  };

  try {
    await assertLockedDown(context, commonDir);

    return null;
  } catch (error) {
    return /** @type {Error} */ (error).message;
  }
};

/**
 * Why a registered worktree must stay, asking git with its git dirs pinned: it
 * is not registered, locked, dirty, its HEAD is on no branch or tag, or git may
 * not run there.
 *
 * @param {JanitorPass} pass - The running pass
 * @param {object} worktree - The worktree
 * @param {string} worktree.dir - Its directory
 * @param {string} worktree.commonDir - Its repository's git dir
 * @param {CommandRunner} git - Runs git
 * @returns {Promise<string | null>} The reason to keep it, or null when it may
 * go
 */
const keepReason = async (pass, { dir, commonDir }, git) => {
  const gitDir = join(commonDir, 'worktrees', basename(dir));
  const registered = await isDirectory(gitDir);
  if (!registered) {
    return 'kept: its repository does not list it';
  }

  const locked = await pathExists(join(gitDir, 'locked'));
  if (locked) {
    return 'kept: locked';
  }

  const refused = await refusal(pass, commonDir, git);
  if (refused) {
    return `kept: ${refused}`;
  }

  const pinned = {
    cwd: dir,
    env: { GIT_DIR: gitDir, GIT_COMMON_DIR: commonDir, GIT_WORK_TREE: dir },
  };
  const status = await git(
    [...HARDENED_GIT, 'status', '--porcelain', '--ignore-submodules=dirty'],
    pinned
  );
  if (status.code !== 0) {
    return 'kept: git status failed';
  }

  if (status.stdout.trim()) {
    return 'kept: uncommitted changes';
  }

  const unchecked = await hasSubmodule(dir, pinned, git);
  if (unchecked) {
    return 'kept: a submodule may have uncommitted changes';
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
 * Refuses to remove the folder of a job that started again: sizes and Git take
 * their time. Asked right before the removal this only narrows the gap, as a
 * folder has no lock.
 *
 * @param {JanitorPass} pass - The running pass
 * @param {string} dir - The worktree
 * @returns {Promise<void>}
 */
const assertIdle = async (pass, dir) => {
  const active = await jobActive(pass, basename(dir));
  if (active) {
    throw conflict('its job started again');
  }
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
  const remove = async () => {
    await assertIdle(pass, dir);
    await safeRemoveTree(dir, [pass.paths.worktreesDir]);
    await rm(checkoutBaseFile(pass.paths, basename(dir)), { force: true });
  };
  const unfinished = await isUnfinished(dir);
  if (unfinished) {
    const gone = await perform(
      pass,
      {
        ...entry,
        note: `idle ${hours}h, no job had it: its start was cut off`,
      },
      async () => {
        await assertIdle(pass, dir);
        if (commonDir) {
          await dropNew(commonDir, basename(dir));
        }
        await remove();
      }
    );

    return gone && pass.apply;
  }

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

  const reason = await keepReason(pass, { dir, commonDir }, git);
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
 * Drops the entries of deleted worktrees from their repository. Git would look
 * for them in files that an agent can write, and delete the folder that those
 * name. In the jail it does not see the other worktrees either.
 *
 * @param {string} commonDir - The repository's git dir
 * @param {string[]} dirs - The worktrees
 * @returns {Promise<void>}
 */
const dropEntries = async (commonDir, dirs) => {
  const own = await isOwnList(commonDir);
  for (const dir of own ? dirs : []) {
    // The project's next job tries again what stays here.
    const entry = join(commonDir, 'worktrees', basename(dir));
    await dropGone(entry).catch(() => {});
  }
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
  /** @type {Map<string, string[]>} */
  const removals = new Map();
  const repos = await projectRepositories(pass, git);
  const projectDirs = await listDirs(pass.paths.worktreesDir);
  for (const projectDir of projectDirs) {
    const commonDir = await commonDirOf(pass, projectDir, repos);
    const dirs = await listDirs(projectDir);
    for (const dir of dirs) {
      const removed = await cleanWorktree(pass, { dir, commonDir }, git);
      if (removed && commonDir) {
        removals.set(commonDir, [...(removals.get(commonDir) ?? []), dir]);
      }
    }
  }

  const jailed = hasJail(pass.paths);
  for (const [commonDir, dirs] of removals) {
    const refused = await refusal(pass, commonDir, git);
    if (refused) {
      continue;
    }

    if (jailed) {
      await dropEntries(commonDir, dirs);
      continue;
    }

    const env = { GIT_DIR: commonDir, GIT_COMMON_DIR: commonDir };
    await git([...HARDENED_GIT, 'worktree', 'prune'], { env });
  }
};
