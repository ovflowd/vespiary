import { randomUUID } from 'node:crypto';
import { mkdir, rename } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { invalid } from '#core/errors.mjs';
import { pathExists } from '#core/fs.mjs';
import { safeSource } from '#git/remote.mjs';

import { GIT_TIMEOUTS } from './constants.mjs';
import { chmodNoFollow } from './files.mjs';
import { fetchBranches, fetchObjects } from './origin-fetch.mjs';
import { lockDown } from './repo-guard.mjs';
/** @import {Project} from '#services/types.d.ts' */
/** @import {GitOptions,WorkspaceContext} from './types.d.ts' */

/**
 * The maintenance git starts by itself when a fetch in the clone is done.
 *
 * @param {WorkspaceContext} context - The workspace context
 * @param {GitOptions} at - The shared clone
 * @returns {Promise<void>}
 */
const maintain = async (context, at) => {
  const auto = await context.probe(
    ['config', '--type=bool', 'maintenance.auto'],
    at
  );
  if (auto?.trim() === 'false') {
    return;
  }

  const run = ['maintenance', 'run', '--auto', '--quiet'];
  // Git before 2.47 refuses `--detach` and always leaves the work to the
  // background.
  const started = await context.probe([...run, '--detach'], at);
  if (started === null) {
    await context.probe(run, at);
  }
};

/**
 * Creates a directory the daemon owns; isolated, the agent's group may pass
 * through it.
 *
 * @param {WorkspaceContext} context - The workspace context
 * @param {string} dir - The directory
 * @returns {Promise<void>}
 */
export const mkdirShared = async (context, dir) => {
  await mkdir(dir, { recursive: true, mode: 0o700 });

  if (context.isolated) {
    await chmodNoFollow(dir, 0o710);
  }
};

/**
 * Clones a git project's source into its shared clone, or fetches it when the
 * clone exists.
 *
 * @param {WorkspaceContext} context - The workspace context
 * @param {Project} project - A `git` project
 * @param {Record<string, string>} [auth] - The job's git credential, as
 * environment for the commands that reach the remote
 * @returns {Promise<string>} The shared clone's directory
 */
export const syncClone = async (context, project, auth = {}) => {
  if (!safeSource(project.source)) {
    throw invalid('use a credential-free Git URL');
  }
  const { isolated, env } = context;
  const repoDir = context.paths.repo(project.name);
  const commonDir = join(repoDir, '.git');
  context.gitDirs.set(repoDir, commonDir);
  context.sources.set(repoDir, project.source);
  const cloned = await pathExists(commonDir);
  if (cloned) {
    // Isolated, the clone's own directory is closed to the group before git
    // runs in it: an agent could swap its `.git` for one it wrote.
    if (isolated) {
      await chmodNoFollow(repoDir, 0o750);
      // A standalone clone has no commondir file. Git's worktree helper
      // can follow a stray redirect even when its parent is pinned.
      const redirect = join(commonDir, 'commondir');
      await rename(redirect, join(repoDir, `commondir-${randomUUID()}`)).catch(
        error => {
          if (error.code !== 'ENOENT') {
            throw error;
          }
        }
      );
    }

    const at = context.at(repoDir, GIT_TIMEOUTS.fetch);
    const url = await context.probe(['remote', 'get-url', 'origin'], at);
    if (url !== null && url.trim() !== project.source) {
      await context.run(['remote', 'set-url', 'origin', project.source], at);
    }

    await fetchBranches(context, repoDir, auth);
    await maintain(context, at);
  } else {
    await mkdirShared(context, dirname(repoDir));
    // Blobless and without a checkout: `loadFiles` fetches the files a job
    // needs, the shared clone stays small.
    const shared = isolated ? ['--config', 'core.sharedRepository=group'] : [];
    await context.run(
      [
        'clone',
        '--filter=blob:none',
        '--no-checkout',
        ...shared,
        '--',
        project.source,
        repoDir,
      ],
      { env: { ...env, ...auth }, timeoutMs: GIT_TIMEOUTS.clone }
    );

    if (isolated) {
      await chmodNoFollow(repoDir, 0o750);
    }
  }

  if (isolated) {
    await lockDown(context, commonDir);
  }

  return repoDir;
};

/**
 * Loads the files of some commits into the blobless clone. Otherwise Git asks
 * for them in the middle of a checkout, merge or diff. Those can run hooks and
 * filters a job has set up, or belong to its agent, so they never get the
 * credential.
 *
 * @param {WorkspaceContext} context - The workspace context
 * @param {string} repoDir - The shared clone
 * @param {unknown[]} commits - The commits. Unknown ones are left out
 * @param {Record<string, string>} [auth] - The job's git credential, empty for
 * the node's own login. Left out for a repository that has all its files
 * @returns {Promise<void>}
 */
export const loadFiles = async (context, repoDir, commits, auth) => {
  if (!auth) {
    return;
  }

  const at = context.at(repoDir, GIT_TIMEOUTS.fetch);
  const missing = await context.probe(
    [
      'rev-list',
      '--objects',
      '--missing=print',
      '--quiet',
      '--no-walk',
      '--ignore-missing',
      '--stdin',
    ],
    { ...at, input: commits.filter(Boolean).join('\n') }
  );
  if (!missing) {
    return;
  }

  await fetchObjects(context, repoDir, auth, missing.replaceAll('?', ''));
};

/**
 * Where a path project lives in git: its repository's top level and the folder
 * below it. A folder outside any repository, or not tracked by the one it sits
 * in, is a plain folder.
 *
 * @param {WorkspaceContext} context - The workspace context
 * @param {string} folder - The project's folder
 * @returns {Promise<{ toplevel: string, subdir: string } | null>} The location,
 * or null for a plain folder
 */
export const locateFolder = async (context, folder) => {
  const { env } = context;
  const location = await context.probe(
    ['rev-parse', '--show-toplevel', '--show-prefix'],
    { cwd: folder, env }
  );
  const [toplevel = '', below = ''] = location?.split('\n') ?? [];
  if (!toplevel) {
    return null;
  }

  const subdir = below.replace(/\/$/, '');
  if (subdir) {
    const tracked = await context.probe(
      ['rev-parse', '--verify', '--quiet', `HEAD:${subdir}`],
      { cwd: toplevel, env }
    );
    if (!tracked?.trim()) {
      return null;
    }
  }

  return { toplevel, subdir };
};

/**
 * The shared git dir of the repository a directory is in.
 *
 * @param {WorkspaceContext} context - The workspace context
 * @param {string} dir - A directory in the repository
 * @returns {Promise<string>} The absolute common git dir
 */
export const commonDirOf = async (context, dir) => {
  const out = await context.run(
    ['rev-parse', '--path-format=absolute', '--git-common-dir'],
    { cwd: dir, env: context.env }
  );

  return out.trim();
};
