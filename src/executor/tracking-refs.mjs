/**
 * What a project's host says its branches are at. The daemon fetches into a
 * repository of its own and keeps the answer, since the shared clone is the
 * jobs' too. The clone gets the answer as well, for the jobs' own use.
 */
import { readdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { pinChild } from '#cluster/files/directory.mjs';
import { conflict } from '#core/errors.mjs';
import { lstatOrNull } from '#core/fs.mjs';

import { HARDENED_GIT, OWN_GIT } from './constants.mjs';
import { pathForHand } from './git-jail-fixed.mjs';

/** @import { GitOptions, WorkspaceContext } from './types.d.ts' */
/** @typedef {Map<string, { id: string, link: string }>} Refs */

/** Where a clone keeps the branches of its host. */
export const TRACKING = 'refs/remotes/origin/';

const TRACKED = TRACKING.slice(0, -1);
const TRACKED_HEAD = `${TRACKING}HEAD`;
const TAGS = 'refs/tags/';

/** The commit of the host's `HEAD`, in the daemon's own repository. */
const HOST_HEAD = 'refs/host/HEAD';

/**
 * What to fetch. As a pattern, `HEAD` may be missing: that of a bare repository
 * can name a branch nobody has pushed.
 */
export const REFSPECS = [`+refs/heads/*:${TRACKING}*`, `+HEAD*:${HOST_HEAD}*`];

/** A name Git takes for a ref, and that was UTF-8. */
const NO_REF = /(?:^|\/)\.|\.\.|\.lock$|[\0- ~^:?*[\\\u007F\uFFFD]|@\{|\.$/;

/** No path is longer, so git cannot keep a ref of such a name in a file. */
const MAX_NAME = 4096;

/** What opening a folder says when something else is there by now. */
const REPLACED = new Set(['E_FORBIDDEN', 'ENOENT', 'ENOTDIR', 'ELOOP']);

/**
 * The refs of a repository. Links that lead nowhere are not among them.
 *
 * @param {WorkspaceContext} context - The workspace context
 * @param {GitOptions} options - The repository
 * @param {string[]} prefixes - Where to look
 * @returns {Promise<Refs>} The commit or tag of each, and the ref it links to
 */
const listRefs = async (context, options, prefixes) => {
  const out = await context.run(
    [
      'for-each-ref',
      '--format=%(objectname) %(refname) %(symref)',
      ...prefixes,
    ],
    options
  );
  /** @type {Refs} */
  const refs = new Map();
  for (const line of out.split('\n')) {
    const [id, name, link = ''] = line.split(' ');
    if (name && !NO_REF.test(name)) {
      refs.set(name, { id, link });
    }
  }

  return refs;
};

/**
 * Keeps what the host said to a new clone. No job may have had access to it.
 *
 * @param {WorkspaceContext} context - The workspace context
 * @param {string} repoDir - The shared clone
 * @returns {Promise<void>}
 */
export const rememberClone = async (context, repoDir) => {
  const refs = await listRefs(context, context.at(repoDir), [TRACKING]);
  context.tips.set(
    repoDir,
    new Map([...refs].map(([name, { id }]) => [name, id]))
  );
};

/**
 * Tells the daemon's own repository what the clone has, so that the host sends
 * only the rest and no tag twice.
 *
 * @param {WorkspaceContext} context - The workspace context
 * @param {string} repoDir - The shared clone
 * @param {string} dir - The daemon's own repository, without any refs
 * @returns {Promise<Refs>} The clone's tags and tracking branches
 */
export const seedRefs = async (context, repoDir, dir) => {
  const refs = await listRefs(context, context.at(repoDir), [TRACKING, TAGS]);
  const lines = [...refs]
    .filter(([name, { link }]) => !link && name !== TRACKED_HEAD)
    .map(([name, { id }]) => `${id} ${name}\n`);
  await writeFile(join(dir, 'packed-refs'), lines.join(''));

  return refs;
};

/**
 * Refuses to write a ref or its log through a link, which can lead out of the
 * clone.
 *
 * @param {string} gitDir - The shared git dir
 * @param {string[]} refs - The refs to write
 * @returns {Promise<void>}
 */
const refuseLinks = async (gitDir, refs) => {
  const paths = new Set(refs.map(ref => join('logs', ref)));
  for (const file of [...refs, ...paths]) {
    for (let dir = dirname(file); dir !== '.'; dir = dirname(dir)) {
      paths.add(dir);
    }
  }

  for (const path of paths) {
    const info = await lstatOrNull(join(gitDir, path));
    if (info?.isSymbolicLink()) {
      throw conflict(
        `${pathForHand(join(gitDir, path)).shown} is a link, so Vespiary does not write the host's branches there. A job can have made it. While no job runs, the owner must remove the link (${OWN_GIT}). Then run the job again`
      );
    }
  }
};

/**
 * What Git says first, without the names in it. A job can have chosen those, and
 * Git does not mark a quote that is in one. So its name could pass for a command.
 * Git allows no space in a name, so each is in one word with its folder.
 *
 * @param {string} said - Git's message
 * @returns {string} The reason alone
 */
const withoutNames = said =>
  said
    .split('\n')[0]
    .split(' ')
    .map(word => (/^[\w'()-]+[.,:;]?$/.test(word) ? word : '…'))
    .join(' ')
    .replace(/\.$/, '');

/** The locks of Git that are in the git dir itself. */
const LOCKS = ['packed-refs.lock', 'HEAD.lock'];

/**
 * What can be in the way of the host's refs, by paths that no job chose a part
 * of. The time to remove them comes before the word to do so: a job's error is
 * also shown cut short.
 *
 * @param {string} gitDir - The shared git dir
 * @param {string} said - Git's message
 * @returns {Promise<string>} Where it is, and what the owner has to do
 */
const whatToRemove = async (gitDir, said) => {
  /** @param {string} name - What is in the git dir */
  const at = name => pathForHand(join(gitDir, name)).shown;
  for (const name of LOCKS) {
    const lock = await lstatOrNull(join(gitDir, name));
    if (lock) {
      return `${at(name)} is in the way. While no job of this project runs, the owner must remove it (${OWN_GIT})`;
    }
  }

  const folders = [TRACKED, join('logs', TRACKED)];
  const tag = /^[^']*'refs\/tags\//.test(said);
  if (tag) {
    folders.push(TAGS.slice(0, -1));
  }

  return `A job can have left something in ${folders.map(at).join(' or ')}. While no job of this project runs, the owner must remove those folders (${OWN_GIT}): a job can lead these paths elsewhere. What the host has comes back with the next fetch${tag ? ', but not the tags that only this clone has' : ''}`;
};

/**
 * Runs a Git command that writes refs of the clone.
 *
 * @param {WorkspaceContext} context - The workspace context
 * @param {string} repoDir - The shared clone
 * @param {string[]} refs - The refs it writes
 * @param {{ args: string[], input?: string }} command - The command
 * @returns {Promise<void>}
 */
const write = async (context, repoDir, refs, { args, input }) => {
  await refuseLinks(join(repoDir, '.git'), refs);
  try {
    await context.run([...HARDENED_GIT, ...args], {
      ...context.at(repoDir),
      input,
    });
  } catch (error) {
    const { message } = /** @type {Error} */ (error);
    const advice = await whatToRemove(join(repoDir, '.git'), message);
    throw conflict(
      `could not write the host's branches into ${pathForHand(repoDir).shown}: ${withoutNames(message)}. ${advice}. Then run the job again`,
      undefined,
      error
    );
  }
};

/**
 * Changes refs of the clone themselves, never what a link among them leads to.
 *
 * @param {WorkspaceContext} context - The workspace context
 * @param {string} repoDir - The shared clone
 * @param {[string, string?][]} refs - Names, with the new value or without one
 * to delete it
 * @returns {Promise<void>}
 */
const updateRefs = async (context, repoDir, refs) => {
  if (!refs.length) {
    return;
  }

  const names = refs.map(([name]) => name);
  const lines = refs.map(([name, id]) =>
    id ? `update ${name} ${id}\n` : `delete ${name}\n`
  );
  await write(context, repoDir, names, {
    args: ['update-ref', '--no-deref', '-m', 'fetch origin', '--stdin'],
    input: lines.join(''),
  });
};

/**
 * Opens a folder that jobs can replace, without following a link.
 *
 * @param {AsyncDisposableStack} stack - How long it stays open
 * @param {string} path - The folder, reached through the open one it is in
 * @returns {Promise<string | null>} Where to reach it until then, or null if
 * there is no folder
 */
const openFolder = async (stack, path) => {
  const info = await lstatOrNull(path);
  if (!info?.isDirectory()) {
    return null;
  }

  // macOS and Windows have no agent user.
  if (process.platform !== 'linux') {
    return path;
  }

  try {
    const dir = await pinChild(stack, path, info);

    return dir;
  } catch (error) {
    if (REPLACED.has(/** @type {NodeJS.ErrnoException} */ (error).code ?? '')) {
      return null;
    }

    throw error;
  }
};

/**
 * Adds the names of the refs in an open folder and in the folders below it.
 *
 * @param {string[]} names - Where to add them
 * @param {string} dir - The open folder
 * @param {string} prefix - How the names in it start
 * @returns {Promise<void>}
 */
const addNames = async (names, dir, prefix) => {
  // Git passes over a folder it may not open, too.
  const entries = await readdir(dir, { withFileTypes: true }).catch(error => {
    if (error.code !== 'EACCES') {
      throw error;
    }

    return [];
  });
  for (const entry of entries) {
    const name = `${prefix}${entry.name}`;
    if (name.length > MAX_NAME || NO_REF.test(name)) {
      continue;
    }

    if (!entry.isDirectory()) {
      names.push(name);
      continue;
    }

    await using stack = new AsyncDisposableStack();
    const folder = await openFolder(stack, join(dir, entry.name));
    if (folder) {
      await addNames(names, folder, `${name}/`);
    }
  }
};

/**
 * Tracking branches in files of their own, also links that lead nowhere.
 *
 * @param {string} gitDir - The shared git dir
 * @returns {Promise<string[]>} Their names
 */
const looseBranches = async gitDir => {
  /** @type {string[]} */
  const names = [];
  await using stack = new AsyncDisposableStack();
  let dir = gitDir;
  for (const name of ['.', ...TRACKING.split('/').filter(Boolean)]) {
    const folder = await openFolder(stack, join(dir, name));
    if (!folder) {
      return names;
    }

    dir = folder;
  }
  await addNames(names, dir, TRACKING);

  return names;
};

/**
 * The branch `origin/HEAD` should name. Git before 2.48 tells only the commit of
 * the host's, which several branches can share.
 *
 * @param {Refs} host - What the host said
 * @param {string[]} branches - Its branches
 * @param {string | undefined} link - The one the clone names now
 * @returns {string | undefined} The branch, or undefined if the host names none
 */
const headBranch = (host, branches, link) => {
  const tip = host.get(HOST_HEAD)?.id;
  const same = branches.filter(name => host.get(name)?.id === tip);
  const known = [host.get(TRACKED_HEAD)?.link, link, `${TRACKING}main`];

  return known.find(name => name && same.includes(name)) ?? same[0];
};

/**
 * Takes in what the host said, after a fetch into the daemon's own repository.
 *
 * @param {WorkspaceContext} context - The workspace context
 * @param {string} repoDir - The shared clone
 * @param {GitOptions} own - The daemon's own repository
 * @param {Refs} had - What the clone had before
 * @returns {Promise<void>}
 */
export const takeAnswer = async (context, repoDir, own, had) => {
  const host = await listRefs(context, own, [TRACKING, TAGS, HOST_HEAD]);
  const branches = [...host.keys()].filter(
    name => name.startsWith(TRACKING) && name !== TRACKED_HEAD
  );
  const tips = new Map(branches.map(name => [name, host.get(name)?.id ?? '']));
  const head = host.get(HOST_HEAD);
  if (head) {
    tips.set(TRACKED_HEAD, head.id);
  }
  context.tips.set(repoDir, tips);

  const now = await listRefs(context, context.at(repoDir), [TRACKING]);
  const loose = await looseBranches(join(repoDir, '.git'));
  const all = new Set([...now.keys(), ...loose]);
  const link = now.get(TRACKED_HEAD)?.link;
  const target = headBranch(host, branches, link);
  /** @type {[string, string?][]} */
  const gone = [...all]
    .filter(name => (name === TRACKED_HEAD ? !target : !tips.has(name)))
    .map(name => [name]);
  /** @type {[string, string][]} */
  const changed = [...host]
    .filter(([name, { id }]) => {
      const old = now.get(name);

      return name.startsWith(TAGS)
        ? !had.has(name)
        : name !== TRACKED_HEAD &&
            name !== HOST_HEAD &&
            (old?.id !== id || Boolean(old.link));
    })
    .map(([name, { id }]) => [name, id]);
  // First, as a branch `a` keeps Git from making `a/b`.
  await updateRefs(context, repoDir, gone);
  await updateRefs(context, repoDir, changed);
  if (target && target !== link) {
    await write(context, repoDir, [TRACKED_HEAD], {
      args: ['symbolic-ref', '-m', 'fetch origin', TRACKED_HEAD, target],
    });
  }
};
