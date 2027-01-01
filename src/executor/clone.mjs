import { randomUUID } from 'node:crypto';
import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  realpath,
  rename,
  rm,
  rmdir,
} from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { invalid } from '#core/errors.mjs';
import { pathExists } from '#core/file-entry.mjs';
import { safeSource } from '#git/remote.mjs';

import { keepList } from './checkout-list.mjs';
import { GIT_TIMEOUTS, PERMISSION_BITS, OWN_GIT } from './constants.mjs';
import { PermanentJobError } from './errors.mjs';
import { chmodNoFollow } from './files.mjs';
import { leaveAnswer } from './host-branches.mjs';
import { loadLfs } from './lfs.mjs';
import { fetchBranches, fetchObjects } from './origin-fetch.mjs';
import { closeClone, editConfig, lockDown } from './repo-guard.mjs';
import { rememberClone } from './tracking-refs.mjs';
/** @import {Project} from '#services/types.d.ts' */
/** @import {GitOptions,WorkspaceContext} from './types.d.ts' */

/** What Vespiary itself puts next to a clone. */
const FOLDER_ENTRY = /^(?:clone|fetch|commondir|removed)-/;

/** A git that was cut off can still write for a moment. */
const CLEAN_UP = { recursive: true, force: true, maxRetries: 5 };

/**
 * Maintenance in the jail, which ends with git: the work is not left to the
 * background there. Git sees no checkouts, so it must not delete the objects
 * that only they use.
 *
 * @param {WorkspaceContext} context - The workspace context
 * @param {string[]} run - The command
 * @param {GitOptions} at - The shared clone
 * @returns {Promise<void>}
 */
const maintainInJail = async (context, run, at) => {
  const settings = [
    'gc.autoDetach=false',
    'maintenance.autoDetach=false',
    'gc.pruneExpire=never',
  ].flatMap(pair => ['-c', pair]);
  try {
    await context.probe([...settings, ...run], {
      ...at,
      timeoutMs: GIT_TIMEOUTS.clone,
    });
  } catch (error) {
    context.log.warn({ err: error }, 'could not tidy a clone');
  }
};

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

  // It writes packs, so it keeps the multi-pack-index true to them.
  const run = [
    '-c',
    'core.multiPackIndex=true',
    'maintenance',
    'run',
    '--auto',
    '--quiet',
  ];
  if (context.isolated) {
    // Nothing waits for it, as without the jail.
    void maintainInJail(context, run, at);
    return;
  }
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
 * Makes a project's folder for its clone. Nobody else gets into it before the
 * clone is there.
 *
 * @param {WorkspaceContext} context - The workspace context
 * @param {string} path - The folder, or the owner's link to it
 * @returns {Promise<string>} The folder itself
 * @throws {PermanentJobError} When something else is in its place
 */
const makeFolder = async (context, path) => {
  await mkdirShared(context, dirname(path));
  await mkdir(path, { recursive: true, mode: 0o700 });
  const repoDir = await realpath(path);
  const { mode } = await lstat(repoDir);
  const closed = !context.isolated || (mode & PERMISSION_BITS) === 0o700;
  let own = true;
  if (!closed) {
    // 0700 only at the end: cut off before, the folder still counts as open.
    own = await chmodNoFollow(repoDir, 0o1700);
  }
  /** @type {string[]} */
  let names = [];
  if (own) {
    names = await readdir(repoDir);
  }
  if (!own || !names.every(name => FOLDER_ENTRY.test(name))) {
    throw new PermanentJobError(
      `${repoDir} is not an empty folder of the daemon's user, so nothing can be cloned into it. While no job runs, the owner must move it away, and run no Git in it (${OWN_GIT})`
    );
  }

  // What a clone or fetch left that was cut off. In a folder that was open it
  // stays.
  for (const name of names.filter(entry => /^(?:clone|fetch)-/.test(entry))) {
    const left = join(repoDir, name);
    if (closed) {
      await rm(left, CLEAN_UP);
    } else {
      await rename(left, join(repoDir, `removed-${randomUUID()}`));
    }
  }

  if (!closed) {
    await chmodNoFollow(repoDir, 0o700);
  }

  return repoDir;
};

/**
 * Clones a git project's source. Git leaves a clone open to the group while it
 * works, so it does that where only the daemon gets in. The project has a clone
 * once this one is complete and closed.
 *
 * @param {WorkspaceContext} context - The workspace context
 * @param {{ source: string, repoDir: string, full: boolean }} clone - The project's
 * URL, its folder and whether to download all files
 * @param {Record<string, string>} auth - The job's git credential
 * @returns {Promise<void>}
 */
const makeClone = async (context, { source, repoDir, full }, auth) => {
  const { isolated, env } = context;
  const folder = await makeFolder(context, repoDir);
  const dir = await mkdtemp(join(repoDir, 'clone-'));
  const gitDir = join(dir, '.git');
  try {
    // By default `loadFiles` downloads only the files a job needs.
    const shared = isolated ? ['--config', 'core.sharedRepository=group'] : [];
    await context.run(
      [
        'clone',
        ...(full ? [] : ['--filter=blob:none']),
        '--no-checkout',
        ...shared,
        '--',
        source,
        dir,
      ],
      { env: { ...env, ...auth }, timeoutMs: GIT_TIMEOUTS.clone }
    );

    if (isolated) {
      await lockDown(context, gitDir);
      await keepList(gitDir);
    }
    await rename(gitDir, join(repoDir, '.git'));
    // While the folder is still closed to the group.
    await rememberClone(context, repoDir);
    await leaveAnswer(context, repoDir);
  } finally {
    // Must not hide why the clone failed. The next try removes what stays.
    await rm(dir, CLEAN_UP).catch(() => {});
  }

  if (isolated) {
    // A git that was cut off can have made its folder again, empty.
    const names = await readdir(repoDir);
    for (const name of names.filter(entry => entry.startsWith('clone-'))) {
      await rmdir(join(repoDir, name)).catch(() => {});
    }
    await chmodNoFollow(folder, 0o750);
  }
};

/**
 * Records which Git dir and host the clone of a project has, which its own
 * config cannot say: jobs can write it. A repair needs both too, also in a
 * daemon that has not fetched yet.
 *
 * @param {WorkspaceContext} context - The workspace context
 * @param {Project} project - A `git` project
 * @returns {string} The clone's folder
 * @throws {VespiaryError} For a URL with a credential
 */
export const nameClone = (context, project) => {
  if (!safeSource(project.source)) {
    throw invalid('use a credential-free Git URL');
  }
  const repoDir = context.paths.repo(project.name);
  context.gitDirs.set(repoDir, join(repoDir, '.git'));
  context.sources.set(repoDir, project.source);

  return repoDir;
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
  const { isolated } = context;
  const repoDir = nameClone(context, project);
  const commonDir = join(repoDir, '.git');
  const full = project.providerOverrides?.clone === 'full';
  const cloned = await pathExists(commonDir);
  if (cloned) {
    // Isolated, the clone's own directory is closed to the group before git
    // runs in it.
    if (isolated) {
      await closeClone(context, repoDir);
    }

    const at = context.at(repoDir, GIT_TIMEOUTS.fetch);
    const url = await context.probe(['remote', 'get-url', 'origin'], at);
    if (url !== null && url.trim() !== project.source) {
      await editConfig(context, join(commonDir, 'config'), [
        ['--replace-all', 'remote.origin.url', project.source],
      ]);
    }

    const filter = 'remote.origin.partialclonefilter';
    let convert = false;
    if (full) {
      const current = await context.run(['config', '--get', filter], {
        ...at,
        allowNoMatch: true,
      });
      convert = Boolean(current);
    }
    await fetchBranches(context, repoDir, auth, { convert });
    if (convert) {
      // Only after a successful refetch. Keep the promisor for old local
      // branches whose commits the host may no longer have.
      await editConfig(context, join(commonDir, 'config'), [
        ['--unset-all', filter],
      ]);
    }
    await maintain(context, at);
  } else {
    await makeClone(context, { source: project.source, repoDir, full }, auth);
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
  if (missing) {
    await fetchObjects(context, repoDir, auth, missing.replaceAll('?', ''));
  }
  await loadLfs(context, repoDir, commits, auth);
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
