import { mkdir, mkdtemp, rename, rm, symlink } from 'node:fs/promises';
import { join } from 'node:path';

import { unavailable } from '#core/errors.mjs';
import { pathExists, readTextFile } from '#core/fs.mjs';

import { GIT_TIMEOUTS, HARDENED_GIT } from './constants.mjs';

/** @import {VespiaryError} from '#core/errors.mjs' */
/** @import {WorkspaceContext} from './types.d.ts' */
/** @typedef {{dir: string, fetch: (args: string[], options?: {input?: string, timeoutMs?: number}) => Promise<string>}} OwnRepository */

/**
 * The settings of the shared clone a fetch still needs: which files stay out of
 * it, who may read new ones, and whether old branch tips are kept in a log. None
 * of them can run a program or name a host.
 */
const KEPT_CONFIG =
  '^(core\\.(sharedrepository|logallrefupdates)|remote\\.origin\\.(promisor|partialclonefilter))$';

/**
 * What a fetch of branches reads and changes in the shared clone. Git writes
 * and locks the files these links lead to, so commands jobs run in the clone
 * meanwhile stay safe.
 */
const LINKED = ['refs', 'packed-refs', 'reftable', 'logs', 'shallow'];

/**
 * All the settings a fetch gets besides the user's own.
 *
 * @param {WorkspaceContext} context - The workspace context
 * @param {string} repoDir - The shared clone
 * @returns {Promise<string[]>} git's `-c` options
 * @throws {VespiaryError} E_UNAVAILABLE before the first `syncClone`, when only
 * the clone's config could tell the URL
 */
const originConfig = async (context, repoDir) => {
  const source = context.sources.get(repoDir);
  if (!source) {
    throw unavailable(`nothing has fetched ${repoDir} since the start`);
  }

  const kept = await context.probe(
    ['config', '--null', '--get-regexp', KEPT_CONFIG],
    context.at(repoDir)
  );

  return [
    `remote.origin.url=${source}`,
    'remote.origin.fetch=+refs/heads/*:refs/remotes/origin/*',
    // Otherwise git also runs in the repositories a job can name in the
    // `info/alternates` of the objects, to list their refs.
    'core.alternateRefsCommand=true',
    ...(kept ?? '')
      .split('\0')
      .filter(Boolean)
      .map(entry => entry.replace('\n', '=')),
  ].flatMap(pair => ['-c', pair]);
};

/**
 * Fetches into the shared clone from a repository of its own. Jobs can change
 * the clone's config, hooks and git dir, also while another job is prepared, and
 * Git has no way to ignore a repository's config. A URL rewrite, proxy or helper
 * in there would get the login. So this one is new each time, names the
 * project's own URL, and has only its objects and refs in common with the clone.
 *
 * @param {WorkspaceContext} context - The workspace context
 * @param {string} repoDir - The shared clone
 * @param {Record<string, string>} auth - The job's git credential, empty for
 * the node's own login
 * @param {(own: OwnRepository) => Promise<unknown>} work - What to do in it
 * @returns {Promise<void>}
 */
const withOwnRepository = async (context, repoDir, auth, work) => {
  const config = await originConfig(context, repoDir);
  // Git before 2.44 repeats the second option and ignores the variable below.
  const formats = await context.run(
    ['rev-parse', '--show-object-format', '--show-ref-format'],
    context.at(repoDir)
  );
  const [objects, refs] = formats.trim().split('\n');

  // Next to the clone, so that files can be moved into it.
  const dir = await mkdtemp(join(repoDir, 'fetch-'));
  const env = {
    ...context.env,
    GIT_DIR: dir,
    GIT_OBJECT_DIRECTORY: join(repoDir, '.git', 'objects'),
    GIT_DEFAULT_REF_FORMAT: refs,
  };
  try {
    await context.run(
      [
        'init',
        '--bare',
        '--quiet',
        '--template=',
        `--object-format=${objects}`,
      ],
      { cwd: dir, env }
    );
    await work({
      dir,

      /**
       * The one command that gets the login. Maintenance would take the
       * objects that only the clone's worktrees use for garbage.
       *
       * @param {string[]} args - Its arguments
       * @param {{ input?: string, timeoutMs?: number }} [options] - Its stdin,
       * and how long it may take
       * @returns {Promise<string>} git's output
       */
      fetch: (args, { input, timeoutMs = GIT_TIMEOUTS.fetch } = {}) =>
        context.run(
          [
            ...HARDENED_GIT,
            ...config,
            'fetch',
            '--no-auto-maintenance',
            '--no-recurse-submodules',
            ...args,
          ],
          // Git 2.48 learns the host's default branch only with a worktree.
          {
            cwd: dir,
            env: { ...env, GIT_WORK_TREE: dir, ...auth },
            input,
            timeoutMs,
          }
        ),
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

/**
 * The commits whose history is missing, one per line.
 *
 * @param {string} gitDir - The shared git dir
 * @returns {Promise<string | null>} Null for a complete history, and if a job
 * left a list the daemon cannot read
 */
export const readShallow = async gitDir => {
  try {
    const list = await readTextFile(join(gitDir, 'shallow'));
    return list;
  } catch {
    return null;
  }
};

/**
 * Fetches the project's branches into the shared clone, and drops the ones the
 * host no longer has. Also the history a shallow clone lacks, as far as the
 * host has it: a job can have cut it off.
 *
 * @param {WorkspaceContext} context - The workspace context
 * @param {string} repoDir - The shared clone
 * @param {Record<string, string>} auth - The job's git credential
 * @returns {Promise<void>}
 */
export const fetchBranches = async (context, repoDir, auth) => {
  const gitDir = join(repoDir, '.git');
  const shallow = await readShallow(gitDir);
  await withOwnRepository(context, repoDir, auth, async ({ dir, fetch }) => {
    // The only one git does not make itself when the link leads nowhere.
    await mkdir(join(gitDir, 'logs'), { recursive: true });
    for (const name of LINKED) {
      await rm(join(dir, name), { recursive: true, force: true });
      await symlink(join(gitDir, name), join(dir, name));
    }

    // Quiet, or a line for each of very many refs would be more than we read.
    const branches = ['--quiet', '--prune', 'origin'];
    if (shallow === null) {
      await fetch(branches);
    } else {
      try {
        const timeoutMs = GIT_TIMEOUTS.unshallow;
        await fetch(['--unshallow', ...branches], { timeoutMs });
        // Once every commit has its history, git removes the link and not the
        // file. A job can have cut the history again meanwhile.
        const left = await pathExists(join(dir, 'shallow'));
        const now = await readShallow(gitDir);
        if (!left && now === shallow) {
          await rm(join(gitDir, 'shallow'));
        }
      } catch (error) {
        context.log.warn(
          { repoDir, err: error },
          'could not fetch the full history'
        );
        await fetch(branches);
      }
    }

    // Its time says when the branches were last fetched.
    await rename(join(dir, 'FETCH_HEAD'), join(gitDir, 'FETCH_HEAD'));
  });
};

/**
 * Fetches objects into the shared clone by their ids. The new repository has no
 * commits to name to the host, which could take the clone to have all their
 * files and leave these out.
 *
 * @param {WorkspaceContext} context - The workspace context
 * @param {string} repoDir - The shared clone
 * @param {Record<string, string>} auth - The job's git credential
 * @param {string} ids - One id per line
 * @returns {Promise<void>}
 */
export const fetchObjects = (context, repoDir, auth, ids) =>
  withOwnRepository(context, repoDir, auth, ({ fetch }) =>
    fetch(['--no-tags', '--no-write-fetch-head', '--stdin', 'origin'], {
      input: ids,
    })
  );
