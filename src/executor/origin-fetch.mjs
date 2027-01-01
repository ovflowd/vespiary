import { chmod, mkdir, mkdtemp, rename, rm, symlink } from 'node:fs/promises';
import { join } from 'node:path';

import { unavailable } from '#core/errors.mjs';
import { lstatOrNull, readTextFile } from '#core/fs.mjs';

import { GIT_TIMEOUTS, HARDENED_GIT } from './constants.mjs';
import { chmodNoFollow } from './files.mjs';
import { answerIn } from './host-branches.mjs';
import { REFSPECS, seedRefs, takeAnswer } from './tracking-refs.mjs';

/** @import {VespiaryError} from '#core/errors.mjs' */
/** @import {GitOptions, WorkspaceContext} from './types.d.ts' */
/** @typedef {{dir: string, options: GitOptions, fetch: (args: string[], options?: {input?: string, timeoutMs?: number}) => Promise<string>, lfs: (commits: string[]) => Promise<string>, list: (refs: string[]) => Promise<string>}} OwnRepository */

/**
 * The settings of the shared clone a fetch still needs: which files stay out of
 * it, and who may read new ones. None of them can run a program or name a host.
 */
const KEPT_CONFIG =
  '^(core\\.sharedrepository|remote\\.origin\\.(promisor|partialclonefilter))$';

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
    ...REFSPECS.map(refspec => `remote.origin.fetch=${refspec}`),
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
 * @param {WorkspaceContext} context - The workspace context
 * @param {string} repoDir - The shared clone
 * @param {string[]} config - git's `-c` options
 * @param {GitOptions} at - The daemon's own repository, with the login
 * @returns {OwnRepository['list']} What the host has now of some refs, by their
 * full names
 */
const listing = (context, repoDir, config, at) => refs => {
  // By its address, which the Git jail reads after the `--`.
  const source = String(context.sources.get(repoDir));

  return context.run(
    [...HARDENED_GIT, ...config, 'ls-remote', '--', source, ...refs],
    { ...at, timeoutMs: GIT_TIMEOUTS.fetch }
  );
};

/**
 * Fetches into the shared clone from a repository of its own. Jobs can change
 * the clone's config, hooks and git dir, also while another job is prepared, and
 * Git has no way to ignore a repository's config. A URL rewrite, proxy or helper
 * in there would get the login. So this one is new each time, names the
 * project's own URL, and has only its objects in common with the clone.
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
  const format = await context.run(
    ['rev-parse', '--show-object-format'],
    context.at(repoDir)
  );

  // Next to the clone, so that files can be moved into it.
  const dir = await mkdtemp(join(repoDir, 'fetch-'));
  const env = {
    ...context.env,
    GIT_DIR: dir,
    GIT_OBJECT_DIRECTORY: join(repoDir, '.git', 'objects'),
    GIT_DEFAULT_REF_FORMAT: 'files',
  };
  try {
    await context.run(
      [
        'init',
        '--bare',
        '--quiet',
        '--template=',
        `--object-format=${format.trim()}`,
      ],
      { cwd: dir, env }
    );
    const at = { cwd: dir, env: { ...env, GIT_WORK_TREE: dir, ...auth } };
    await work({
      dir,
      options: { cwd: dir, env },

      /**
       * Git LFS takes its address from the project's URL here, not from the
       * project's `.lfsconfig`.
       *
       * @param {string[]} commits - Whose files to load
       * @returns {Promise<string>} git's output
       */
      lfs: async commits => {
        // Not the setting for it: the side of a remote that is a folder would
        // take that for its own.
        const files = join(repoDir, '.git', 'lfs');
        const made = await mkdir(files, { recursive: true });
        if (made) {
          await chmodNoFollow(files, 0o2770);
        }
        await symlink(files, join(dir, 'lfs'));
        const out = await context.run(
          [...HARDENED_GIT, ...config, 'lfs', 'fetch', 'origin', ...commits],
          { ...at, timeoutMs: GIT_TIMEOUTS.clone }
        );
        return out;
      },

      list: listing(context, repoDir, config, at),

      /**
       * Gets objects. Maintenance would take the objects that only the
       * clone's worktrees use for garbage.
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
          { ...at, input, timeoutMs }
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

// Quiet, or a line for each of very many refs would be more than we read.
const BRANCHES = ['--quiet', '--prune', 'origin'];

/**
 * Git removes the link when it restores all history, or replaces it with a
 * regular file if only some boundaries remain. Keep that file for other
 * repositories a job fetched. A job may have cut history again meanwhile.
 *
 * @param {OwnRepository} own - The daemon's fetch repository
 * @param {string} gitDir - The shared git dir
 * @param {string} shallow - The original boundaries
 * @returns {Promise<void>}
 */
const restoreHistory = async ({ dir, fetch }, gitDir, shallow) => {
  const file = join(gitDir, 'shallow');
  const link = join(dir, 'shallow');
  await symlink(file, link);
  await fetch(['--unshallow', ...BRANCHES], {
    timeoutMs: GIT_TIMEOUTS.unshallow,
  });
  const left = await lstatOrNull(link);
  const now = await readShallow(gitDir);
  if (now === shallow) {
    if (!left) {
      await rm(file);
    } else if (left.isFile()) {
      await rename(link, file);
    }
  }
};

/**
 * Check only the branches the host just advertised. A shallow boundary on
 * one of them appears as a root, hiding its parents from the object walk.
 *
 * @param {WorkspaceContext} context - The workspace context
 * @param {GitOptions} options - The daemon's fetch repository
 * @param {string} gitDir - The shared git dir
 * @returns {Promise<void>}
 */
const verifyHistory = async (context, options, gitDir) => {
  const at = { ...options, timeoutMs: GIT_TIMEOUTS.clone };
  const walk = ['rev-list', '--remotes=origin'];
  const file = await lstatOrNull(join(gitDir, 'shallow'));
  if (file) {
    const shallow = await readShallow(gitDir);
    if (shallow === null || Buffer.byteLength(shallow) !== file.size) {
      throw unavailable(
        'Cannot read the shallow history. Retry the job to download its history.'
      );
    }
    const roots = await context.run([...walk, '--max-parents=0'], at);
    const boundaries = new Set(shallow.trim().split('\n'));
    if (
      roots
        .trim()
        .split('\n')
        .some(id => boundaries.has(id))
    ) {
      throw unavailable(
        'The clone is still shallow. Retry the job to download its history.'
      );
    }
  }
  const missing = await context.run(
    [...walk, '--objects', '--quiet', '--missing=print'],
    at
  );
  if (missing.trim()) {
    throw unavailable(
      'The clone is missing branch objects. Retry the job to download its history.'
    );
  }
};

/**
 * Asks the host for the project's branches, keeps its answer for the daemon and
 * puts it into the shared clone, without the ones the host no longer has. Also
 * the history a shallow clone lacks, as far as the host has it: a job can have
 * cut it off.
 *
 * @param {WorkspaceContext} context - The workspace context
 * @param {string} repoDir - The shared clone
 * @param {Record<string, string>} auth - The job's git credential
 * @param {{ convert?: boolean, refetch?: boolean }} [again] - Download all
 * branch history, without a filter to convert a partial clone, or with its
 * filter to repair a damaged one
 * @returns {Promise<void>}
 */
export const fetchBranches = async (
  context,
  repoDir,
  auth,
  { convert = false, refetch = false } = {}
) => {
  const gitDir = join(repoDir, '.git');
  const shallow = await readShallow(gitDir);
  // Unshallowing and refetching together can leave intermediate blobs
  // missing. Start the unfiltered fetch with no refs, even after repair.
  if (convert && shallow !== null) {
    await withOwnRepository(context, repoDir, auth, own =>
      restoreHistory(own, gitDir, shallow)
    );
  }
  await withOwnRepository(context, repoDir, auth, async own => {
    const { dir, fetch } = own;
    // Git downloads nothing again that it takes the clone to have.
    const again = convert || refetch;
    const had = await seedRefs(context, repoDir, again ? undefined : dir);
    if (again || shallow === null) {
      await symlink(join(gitDir, 'shallow'), join(dir, 'shallow'));
      if (again) {
        const unfiltered = convert ? ['--no-filter'] : [];
        await fetch(['--refetch', ...unfiltered, ...BRANCHES], {
          timeoutMs: GIT_TIMEOUTS.clone,
        });
      } else {
        await fetch(BRANCHES);
      }
      if (convert) {
        await verifyHistory(context, own.options, gitDir);
      }
    } else {
      try {
        await restoreHistory(own, gitDir, shallow);
      } catch (error) {
        context.log.warn(
          { repoDir, err: error },
          'could not fetch the full history'
        );
        await fetch(BRANCHES);
      }
    }

    await takeAnswer(context, repoDir, own.options, had);
    // `hostBranches` believes it and its time.
    const answer = join(dir, 'FETCH_HEAD');
    await chmod(answer, 0o600);
    await rename(answer, answerIn(repoDir));
  });
};

/**
 * Fetches the Git LFS files of some commits into the shared clone.
 *
 * @param {WorkspaceContext} context - The workspace context
 * @param {string} repoDir - The shared clone
 * @param {Record<string, string>} auth - The job's git credential
 * @param {string[]} commits - Their ids or names
 * @returns {Promise<void>}
 */
export const fetchLfs = (context, repoDir, auth, commits) =>
  withOwnRepository(context, repoDir, auth, ({ lfs }) => lfs(commits));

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

/**
 * Asks the host where a tag is. The tags of the shared clone are the jobs' too,
 * and a fetch does not put back one that a job moved.
 *
 * @param {WorkspaceContext} context - The workspace context
 * @param {string} repoDir - The shared clone
 * @param {Record<string, string>} auth - The job's git credential
 * @param {string} ref - The tag, as `refs/tags/…`
 * @returns {Promise<string | undefined>} The commit it stands for, undefined if
 * the host has no such tag
 */
export const hostTag = async (context, repoDir, auth, ref) => {
  // What an annotated tag names, which is listed under this.
  const peeled = `${ref}^{}`;
  let said = '';
  await withOwnRepository(context, repoDir, auth, async ({ list }) => {
    said = await list([ref, peeled]);
  });
  const found = new Map(
    said.split('\n').map(line => {
      const [id, name] = line.split('\t');
      return [name, id];
    })
  );

  return found.get(peeled) ?? found.get(ref);
};
