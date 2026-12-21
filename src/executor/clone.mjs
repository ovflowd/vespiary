import { randomUUID } from 'node:crypto';
import { mkdir, rename } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { invalid } from '#core/errors.mjs';
import { pathExists } from '#core/fs.mjs';
import { safeSource } from '#git/remote.mjs';

import { GIT_TIMEOUTS } from './constants.mjs';
import { chmodNoFollow } from './files.mjs';
import { lockDown } from './repo-guard.mjs';
/** @import {Project} from '#services/types.d.ts' */
/** @import {WorkspaceContext} from './types.d.ts' */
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

    const url = await context.probe(
      ['remote', 'get-url', 'origin'],
      context.at(repoDir)
    );
    if (url !== null && url.trim() !== project.source) {
      await context.run(
        ['remote', 'set-url', 'origin', project.source],
        context.at(repoDir)
      );
    }

    const at = context.at(repoDir, GIT_TIMEOUTS.fetch);
    await context.run(['fetch', '--prune', 'origin'], {
      ...at,
      env: { ...at.env, ...auth },
    });
  } else {
    await mkdirShared(context, dirname(repoDir));
    // Blobless and without a checkout: worktrees fetch the blobs they need, the
    // shared clone stays small.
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
