/**
 * A copy of a repository that jobs can write, in which every object id was
 * computed from its content. The daemon packs what it needs from there, drops
 * the packer's index and lets Git name each object again. The copy borrows
 * nothing, and no replace ref, graft, commit-graph or cut of history comes with
 * it unless the daemon puts it there.
 */
import {
  mkdir,
  mkdtemp,
  readdir,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

import { REAL_COMMITS_ENV } from '#core/constants.mjs';
import { VespiaryError } from '#core/errors.mjs';
import { isNotFound, pathExists } from '#core/file-entry.mjs';

import { GIT_TIMEOUTS, HARDENED_GIT, OFFLINE_GIT } from './constants.mjs';
import { PermanentJobError } from './errors.mjs';
import { git, gitConfigEnv } from './git.mjs';
import { cutMessage, cuts, strayCut } from './history-cuts.mjs';
import { removeTree } from './remove-tree.mjs';

/** What the name of an unfinished or passing one begins with. */
export const DRAFT = 'history-';

/** After so many packs, a lasting copy is made again. */
const MAX_PACKS = 50;

/** So many commits are listed at once: Git's output has a limit. */
const COMMITS = 100_000;

/** More than Git takes for one object. A few bytes of a delta can ask for it. */
const ALLOC_LIMIT = '2g';

/**
 * @typedef {object} Copy
 * @property {string} dir - The daemon's repository
 * @property {string} from - The objects folder that jobs can write
 * @property {Record<string, string>} env - The daemon's Git environment
 * @property {string} format - A full object id of the repository
 * @property {number} [timeoutMs] - How long one Git command may take, where
 * somebody waits for the answer or a lock is held
 * @property {string[]} [whole] - For a copy made for one read, where history can
 * be cut: the commits whose history may end at a cut
 */

/**
 * @typedef {object} Source
 * @property {(args: string[], input?: string) => Promise<string>} git - Git that
 * reads the jobs' objects, and nothing else of theirs
 * @property {(ids: string[]) => Promise<Map<string, string>>} types - What is
 * there of these, by id
 * @property {(args: string[], lines: string[]) => Promise<void>} pack - Copies
 * what `pack-objects` makes of these
 * @property {(ids: string[]) => Promise<void>} cut - Ends history at these
 * commits, for both
 */

/**
 * The daemon's Git environment for its own repositories. The user's settings can
 * say that Git takes no folder for a repository unless it is named
 * (`safe.bareRepository`).
 *
 * @param {Record<string, string>} env - The daemon's Git environment
 * @returns {Record<string, string>} The same, for them
 */
export const ownEnv = env => ({
  ...env,
  ...gitConfigEnv(
    [['safe.bareRepository', 'all']],
    Number(env.GIT_CONFIG_COUNT ?? 0)
  ),
});

/**
 * Runs Git in the copy or in the view of the source, offline.
 *
 * @param {Pick<Copy, 'env' | 'timeoutMs'>} copy - The copy
 * @param {string} cwd - The repository
 * @param {string[]} args - git's arguments
 * @param {string} [input] - Its stdin
 * @returns {Promise<string>} Its output
 */
const runIn = ({ env, timeoutMs = GIT_TIMEOUTS.clone }, cwd, args, input) =>
  git([...HARDENED_GIT, ...args], {
    cwd,
    env: {
      ...ownEnv(env),
      ...OFFLINE_GIT,
      ...REAL_COMMITS_ENV,
      GIT_ALLOC_LIMIT: ALLOC_LIMIT,
    },
    input,
    timeoutMs,
  });

/**
 * @param {Copy} copy - The copy
 * @returns {(args: string[], input?: string) => Promise<string>} Git in it
 */
const runInCopy = copy => (args, input) => runIn(copy, copy.dir, args, input);

/**
 * @param {Copy} copy - The copy
 * @returns {Pick<Source, 'git' | 'types'>} Git in it, and what it has
 */
export const inCopy = copy => {
  const run = runInCopy(copy);

  return {
    git: run,
    /**
     * @param {string[]} ids - Full object ids
     * @returns {Promise<Map<string, string>>} The type of each one it has
     */
    types: ids => typesIn(run, ids),
  };
};

/**
 * @param {(args: string[], input: string) => Promise<string>} run - Git in a
 * repository
 * @param {string[]} ids - Full object ids
 * @returns {Promise<Map<string, string>>} The type of each one it has
 */
const typesIn = async (run, ids) => {
  if (!ids.length) {
    return new Map();
  }
  const out = await run(
    ['cat-file', '--batch-check=%(objectname) %(objecttype)'],
    `${ids.join('\n')}\n`
  );

  return new Map(
    out
      .split('\n')
      .map(line => /** @type {[string, string]} */ (line.split(' ')))
      .filter(([, type]) => type && type !== 'missing')
  );
};

/**
 * Makes an empty repository of the daemon's.
 *
 * @param {string} dir - A folder that only the daemon gets into
 * @param {string} id - A full object id of the format it has
 * @param {boolean} [bare] - Whether it never has a checkout
 * @returns {Promise<void>}
 */
export const initRepo = async (dir, id, bare = false) => {
  const sha256 = id.length === 64;
  const settings = [
    '[core]',
    `\trepositoryformatversion = ${sha256 ? 1 : 0}`,
    `\tbare = ${bare}`,
    '\tcommitGraph = false',
    '\tmultiPackIndex = false',
    ...(sha256 ? ['[extensions]', '\tobjectFormat = sha256'] : []),
    '',
  ];
  for (const name of ['objects/pack', 'objects/info', 'refs/heads', 'info']) {
    await mkdir(join(dir, name), { recursive: true });
  }
  await writeFile(join(dir, 'config'), settings.join('\n'));
  await writeFile(join(dir, 'HEAD'), 'ref: refs/heads/none\n');
};

/**
 * @param {string[]} dirs - Repositories
 * @param {string[]} ids - The commits where their history ends, if it is cut
 * @returns {Promise<void>}
 */
const cutAt = async (dirs, ids) => {
  const text = ids.map(id => `${id}\n`).join('');
  for (const dir of dirs) {
    const file = join(dir, 'shallow');
    await (ids.length ? writeFile(file, text) : rm(file, { force: true }));
  }
};

/**
 * Lets work read the jobs' objects through a repository of its own, which is
 * closed to everyone else and gone afterwards.
 *
 * @template T
 * @param {Copy} copy - Where the objects go
 * @param {(source: Source) => Promise<T>} work - What to take
 * @returns {Promise<T>} What it returned
 */
export const withSource = async (copy, work) => {
  const view = await mkdtemp(join(dirname(copy.dir), DRAFT));
  /**
   * @param {string[]} args - git's arguments
   * @param {string} [input] - Its stdin
   * @returns {Promise<string>} Its output
   */
  const run = (args, input) => runIn(copy, view, args, input);
  try {
    await initRepo(view, copy.format);
    // A plain line: the Git jail reads it to tell what to show.
    await writeFile(
      join(view, 'objects', 'info', 'alternates'),
      `${copy.from}\n`
    );

    return await work({
      git: run,
      /**
       * @param {string[]} ids - Full object ids
       * @returns {Promise<Map<string, string>>} The type of each one there
       */
      types: ids => typesIn(run, ids),
      /**
       * @param {string[]} ids - Where history ends
       * @returns {Promise<void>}
       */
      cut: ids => cutAt([view, copy.dir], ids),
      /**
       * @param {string[]} args - For `pack-objects`
       * @param {string[]} lines - Its stdin
       * @returns {Promise<void>}
       */
      async pack(args, lines) {
        const out = await run(
          [
            'pack-objects',
            '--quiet',
            // Looking for similar files takes long with large ones.
            '--window=0',
            '--delta-base-offset',
            // A partial clone lacks files of old commits.
            '--missing=allow-any',
            ...args,
            join(view, 'in'),
          ],
          lines.map(line => `${line}\n`).join('')
        );
        for (const hash of out.split('\n').filter(Boolean)) {
          const pack = join(copy.dir, 'objects', 'pack', `pack-${hash}.pack`);
          // Without the packer's index: Git reads and names every object.
          await rename(join(view, `in-${hash}.pack`), pack);
          // With more threads each one holds a whole object in memory.
          await runIn(copy, copy.dir, ['index-pack', '--threads=1', pack]);
        }
      },
    });
  } finally {
    await removeTree(view);
  }
};

/**
 * What the copy lacks of everything that can be reached from some commits.
 *
 * @param {Copy} copy - The copy
 * @param {string[]} tips - Full commit ids
 * @param {string[]} [flags] - For `rev-list`
 * @returns {Promise<string[]>} The ids it lacks
 */
export const lacking = async (copy, tips, flags = []) => {
  const run = runInCopy(copy);
  const there = await typesIn(run, tips);
  const gone = tips.filter(id => !there.has(id));
  if (!there.size) {
    return gone;
  }
  const out = await run(
    [
      'rev-list',
      '--objects',
      '--quiet',
      '--missing=print',
      ...flags,
      '--stdin',
    ],
    `${[...there.keys()].join('\n')}\n`
  );
  const missing = out.split('\n').filter(line => line.startsWith('?'));

  return [...gone, ...missing.map(line => line.slice(1))];
};

/**
 * Copies what is lacking, asking for what the source does not have either. An
 * object that the source has under a name that is not its content's stops it.
 *
 * @param {Copy} copy - The copy
 * @param {Source} source - The jobs' objects
 * @param {object} needs - What has to be there
 * @param {() => Promise<string[]>} needs.lacks - What is not, yet
 * @param {((ids: string[]) => Promise<unknown>) | undefined} needs.fetch - Gets
 * objects from the project's host into the source
 * @param {boolean} [needs.spare] - Whether the review can do without what
 * nobody has
 * @returns {Promise<void>}
 */
export const complete = async (copy, source, { lacks, fetch, spare }) => {
  let missing = await lacks();
  let fetched = !fetch;
  while (missing.length) {
    const found = await source.types(missing);
    const commits = missing.filter(id => found.get(id) === 'commit');
    const others = missing.filter(
      id => found.has(id) && found.get(id) !== 'commit'
    );
    if (commits.length) {
      await source.pack(['--revs'], commits);
    }
    if (others.length) {
      await source.pack([], others);
    }
    missing = await lacks();
    const there = await source.types(missing);
    const changed = missing.find(id => there.has(id));
    if (changed) {
      throw new PermanentJobError(
        `object ${changed} in ${dirname(copy.from)} is not what its name says. Something changed it there. Run the work again, then request a new review`
      );
    }
    if (missing.length) {
      if (fetched) {
        if (spare) {
          return;
        }
        throw new PermanentJobError(
          `object ${missing[0]} is missing from ${dirname(copy.from)}${fetch ? ' and the host did not send it' : ''}`
        );
      }
      try {
        await fetch?.(missing);
      } catch (error) {
        // The host can have dropped an old commit after a force push.
        if (!spare) {
          throw error;
        }
      }
      fetched = true;
    }
  }
};

/**
 * @param {Copy} copy - A lasting copy
 * @returns {Promise<void>} Once there is one that is not too full
 */
const openCopy = async copy => {
  let packs = null;
  try {
    packs = await readdir(join(copy.dir, 'objects', 'pack'));
  } catch (error) {
    if (!isNotFound(error)) {
      throw error;
    }
  }
  const count = packs?.filter(name => name.endsWith('.pack')).length;
  // Written last: without it, making the copy was cut off.
  const made = await pathExists(join(copy.dir, 'HEAD'));
  if (!made || count === undefined || count > MAX_PACKS) {
    await removeTree(copy.dir);
    await mkdir(copy.dir, { recursive: true, mode: 0o700 });
    await initRepo(copy.dir, copy.format, true);
  }
};

/**
 * @param {Copy} copy - The copy
 * @param {Source} source - The jobs' objects
 * @param {string} listed - Object ids, one per line, a `?` before a missing one
 * @returns {Promise<{ named: number, absent: string[] }>} How many the copy has
 * now, and which the source lacks
 */
const take = async (copy, source, listed) => {
  const lines = listed.split('\n').filter(Boolean);
  const absent = lines.filter(id => id.startsWith('?')).map(id => id.slice(1));
  const ids = new Set(lines.filter(id => !id.startsWith('?')));
  const have = await typesIn(runInCopy(copy), [...ids]);
  const fresh = [...ids].filter(id => !have.has(id));
  if (fresh.length) {
    await source.pack([], fresh);
  }

  return { named: ids.size, absent };
};

/**
 * Copies all commits up to some, and the files of each of those.
 *
 * @param {Copy} copy - The copy
 * @param {Source} source - The jobs' objects
 * @param {string} wanted - Full commit ids, one per line
 * @returns {Promise<string[]>} The files and trees the source lacks
 */
const takeListed = async (copy, source, wanted) => {
  let named = COMMITS;
  for (let skip = 0; named === COMMITS; skip += COMMITS) {
    const range = [`--max-count=${COMMITS}`, `--skip=${skip}`];
    const history = await source.git(['rev-list', ...range, '--stdin'], wanted);
    ({ named } = await take(copy, source, history));
  }
  const contents = await source.git(
    [
      'rev-list',
      '--objects',
      '--no-object-names',
      '--missing=print',
      '--no-walk',
      '--stdin',
    ],
    wanted
  );
  const { absent } = await take(copy, source, contents);

  return absent;
};

/**
 * Brings a copy up to some commits, with all commits before them and the files
 * of each one. A partial clone can lack files: what reads one fails. A lasting
 * copy takes no cut of history, which would stay in it and hide commits later.
 *
 * @param {Copy} copy - A copy that only the daemon gets into
 * @param {string[]} wanted - Full commit ids
 * @returns {Promise<boolean>} False for a lasting copy of a history that is
 * cut: it needs one for this read, with `whole` set
 * @throws {VespiaryError} E_INTERNAL when a commit is not in the repository
 * @throws {PermanentJobError} When a cut would hide changes
 */
export const keepUp = async (copy, wanted) => {
  await openCopy(copy);
  // A ref here says that all of it is.
  const marks = wanted.map(id => join(copy.dir, 'refs', 'heads', id));
  const kept = await Promise.all(marks.map(mark => pathExists(mark)));
  if (kept.every(Boolean)) {
    return true;
  }
  const lines = `${wanted.join('\n')}\n`;

  return withSource(copy, async source => {
    const gitDir = dirname(copy.from);
    const boundaries = await cuts(source, gitDir);
    if (boundaries.length && !copy.whole) {
      return false;
    }
    const ids = boundaries.map(({ id }) => id);
    await source.cut(ids);
    const found = await source.types(wanted);
    if (found.size < new Set(wanted).size) {
      throw new VespiaryError(
        'E_INTERNAL',
        'a commit of this job is not in the repository'
      );
    }
    const gone = await takeListed(copy, source, lines);
    const absent = new Set(gone);
    await complete(copy, source, {
      /** @returns {Promise<string[]>} What is not there yet */
      async lacks() {
        // Every commit before them, and the files of these.
        const history = await lacking(copy, wanted, ['--filter=tree:0']);
        const files = await lacking(copy, wanted, ['--no-walk']);

        return [...new Set([...history, ...files])].filter(
          id => !absent.has(id)
        );
      },
      fetch: undefined,
    });
    if (copy.whole) {
      const stray = await strayCut(inCopy(copy), ids, wanted, copy.whole);
      if (stray) {
        throw new PermanentJobError(cutMessage(gitDir, stray));
      }
    } else if (!absent.size) {
      for (const mark of marks) {
        await writeFile(mark, `${basename(mark)}\n`);
      }
    }

    return true;
  });
};

/**
 * The files that differ between two commits, as a fresh copy of both has them.
 *
 * @template T
 * @param {object} at - Where to work
 * @param {string} at.repoDir - The repository that jobs can write
 * @param {Record<string, string>} at.env - The daemon's Git environment
 * @param {string} at.home - The daemon's home
 * @param {string[]} commits - Full commit ids
 * @param {(run: (args: string[]) => Promise<string>) => Promise<T>} read - Reads
 * the copy
 * @returns {Promise<T>} What it read
 */
export const withCopy = async ({ repoDir, env, home }, commits, read) => {
  const found = await git(
    [
      ...HARDENED_GIT,
      'rev-parse',
      '--path-format=absolute',
      '--git-path',
      'objects',
    ],
    { cwd: repoDir, env }
  );
  const work = await mkdtemp(join(home, DRAFT));
  const copy = {
    dir: join(work, 'copy'),
    from: found.trim(),
    env,
    format: commits[0],
    // Two trees are compared, whatever lies before them.
    whole: commits,
    // The leader waits for this. A job can make Git wait for ever, with a
    // named pipe where an object should be.
    timeoutMs: GIT_TIMEOUTS.default,
  };
  try {
    await keepUp(copy, commits);

    return await read(
      /**
       * @param {string[]} args - git's arguments
       * @returns {Promise<string>} Its output
       */
      args => runIn(copy, copy.dir, args)
    );
  } finally {
    await removeTree(work);
  }
};
