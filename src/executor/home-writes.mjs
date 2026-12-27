/**
 * With an agent user, jobs run in the daemon's group. This takes write access
 * for that group and for others from what the daemon's user runs or reads as
 * settings in its home: programs, the files of shells, Git and the agent CLIs,
 * and caches. It only takes this one right away: it gives none, moves nothing
 * and follows no link. What the daemon starts itself leaves the group no write
 * access either (`#core/umask.mjs`). What its user starts elsewhere can be open
 * again until the next time.
 *
 * Folders come before what is in them. Then nobody else can swap an entry
 * between the look at it and the change of its mode.
 */
import { chmod, readdir, readlink, realpath } from 'node:fs/promises';
import {
  basename,
  delimiter,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
} from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import { pathExists } from '#core/file-entry.mjs';
import { lstatOrNull } from '#core/fs.mjs';
import { CLI_ENTRY } from '#core/shell.mjs';
import { truncate } from '#core/text.mjs';

import { PERMISSION_BITS } from './constants.mjs';

/** @import { Stats } from 'node:fs' */
/** @import { ModuleContext } from '#src/types.d.ts' */

/**
 * @typedef {object} HomeWrites
 * @property {string[]} changed - Entries others could write until now
 * @property {string[]} foreign - Entries of another user
 * @property {string[]} failed - Entries whose mode could not be changed
 * @property {string[]} toJobs - Programs by name that are links to where jobs
 * write
 */

/**
 * @typedef {{ uid: number, kept: Set<string>, result: HomeWrites }} Pass
 * The daemon's user, the folders that stay as they are, and what was found
 */

/**
 * Besides the names that start with a dot: hooks and signing helpers, the
 * accounts' settings and the orchestrators' instructions.
 */
const SETTINGS = Object.freeze([
  'accounts',
  'bin',
  'git',
  'orchestrator',
  'orchestrators',
]);

/** What jobs write, or the daemon shares with other machines. */
const SHARED = Object.freeze(['jobs', 'repos', 'sources', 'worktrees']);

/** What can be large and comes last. */
const CACHES = Object.freeze(['.cache', '.npm']);

const OTHERS_WRITE = 0o022;

/** A Git folder that its owner opened to jobs is like this (repo-guard.mjs). */
const SHARED_GIT = 0o1020;

/** How long the daemon waits for a home with very many files. */
const WAIT_MS = 10_000;

/** How many paths a message names. */
const NAMED_MAX = 10;

/** How many of the changed entries the log names. */
const LOGGED_MAX = 100;

/** How many entries are looked at together. */
const BATCH = 64;

/**
 * @param {string} path - The path
 * @param {string} folder - The folder
 * @returns {boolean} Whether the path lies in the folder
 */
const isBelow = (path, folder) => {
  const rest = relative(folder, path);

  return rest !== '' && !rest.startsWith('..') && !isAbsolute(rest);
};

/**
 * @param {string} path - The path
 * @returns {Promise<string>} The path without links, also of a missing entry
 */
const realOf = async path => {
  try {
    const real = await realpath(path);

    return real;
  } catch {
    return resolve(path);
  }
};

/**
 * Whether a folder is a repository that jobs work in, as a `path` project has
 * one. Only its owner can make a folder sticky.
 *
 * @param {string} path - The folder
 * @param {Stats} info - Its stats
 * @returns {Promise<boolean>} True when jobs are meant to write there
 */
const isSharedRepository = async (path, info) =>
  info.isDirectory() &&
  (info.mode & SHARED_GIT) === SHARED_GIT &&
  pathExists(join(path, 'HEAD'));

/**
 * Takes write access for others from one entry.
 *
 * @param {string} path - The entry
 * @param {Pass} pass - Whose entries, what stays, and where to note the rest
 * @returns {Promise<boolean>} Whether it is a folder to look into
 */
const stripEntry = async (path, { uid, kept, result }) => {
  const info = await lstatOrNull(path);
  if (!info || kept.has(path)) {
    return false;
  }
  const isOpen = !info.isSymbolicLink() && (info.mode & OTHERS_WRITE) !== 0;
  if (info.uid !== uid) {
    if (info.uid !== 0 || isOpen) {
      result.foreign.push(path);
    }
    return false;
  }
  if (isOpen) {
    const isShared = await isSharedRepository(path, info);
    if (isShared) {
      return false;
    }
    await chmod(path, info.mode & PERMISSION_BITS & ~OTHERS_WRITE);
    result.changed.push(path);
  }

  return info.isDirectory();
};

/**
 * Strips one entry, and lists what is in it. One that cannot be changed is
 * noted, and what is in it left alone: others could still swap it.
 *
 * @param {string} path - The entry
 * @param {Pass} pass - Whose entries, and where to note a failure
 * @returns {Promise<string[]>} The entries of a folder
 */
const visit = async (path, pass) => {
  try {
    const isFolder = await stripEntry(path, pass);
    if (!isFolder) {
      return [];
    }
    const names = await readdir(path);

    return names.map(name => join(path, name));
  } catch {
    // Sessions from before still run, so it can also be gone by now.
    const info = await lstatOrNull(path);
    pass.result.failed.push(...(info ? [path] : []));

    return [];
  }
};

/**
 * Strips entries with all that is in them, one level after the other.
 *
 * @param {string[]} roots - The entries, in folders that are done already
 * @param {Pass} pass - Whose entries
 * @returns {Promise<void>}
 */
const stripTrees = async (roots, pass) => {
  let level = roots;
  while (level.length > 0) {
    /** @type {string[]} */
    const next = [];
    for (let i = 0; i < level.length; i += BATCH) {
      const batch = level.slice(i, i + BATCH);
      const entries = await Promise.all(batch.map(path => visit(path, pass)));
      next.push(...entries.flat());
    }
    level = next;
  }
};

/**
 * Strips the folders on the way to one with programs.
 *
 * @param {string} root - The folder with programs
 * @param {string} home - The home, which is done already
 * @param {Pass} pass - Whose entries
 * @returns {Promise<boolean>} Whether the daemon's user owns all of them
 */
const stripWay = async (root, home, pass) => {
  const ways = [];
  for (let dir = dirname(root); isBelow(dir, home); dir = dirname(dir)) {
    ways.unshift(dir);
  }
  for (const way of ways) {
    const isFolder = await stripEntry(way, pass).catch(() => false);
    if (!isFolder) {
      return false;
    }
  }

  return true;
};

/**
 * What the links in a folder of programs lead to.
 *
 * @param {string} dir - The folder
 * @returns {Promise<{ path: string, target: string }[]>} The links
 */
const linksOf = async dir => {
  const names = await readdir(dir).catch(() => []);
  const links = [];
  for (const path of names.map(name => join(dir, name))) {
    const info = await lstatOrNull(path);
    if (info?.isSymbolicLink()) {
      // A link that leads nowhere now can lead to what a job makes later.
      const next = await readlink(path).catch(() => '');
      const target = await realOf(resolve(dir, next));
      links.push({ path, target });
    }
  }

  return links;
};

/**
 * What the daemon's user runs programs and loads modules from in its homes,
 * wherever it is: the folders its environment names with the `lib` next to them,
 * what links in them lead to, and this package.
 *
 * @param {NodeJS.ProcessEnv} env - The daemon's environment
 * @param {{ homes: string[], shared: string[], result: HomeWrites }} options
 * - The homes, the folders jobs write in, and where to note a link into those
 * @returns {Promise<string[]>} The folders and files, the upper ones first
 */
const programsOf = async (env, { homes, shared, result }) => {
  /**
   * @param {string} path - A real path
   * @returns {boolean}
   * True when the path falls under one of the configured home roots.
   */
  const isInHome = path => homes.some(home => isBelow(path, home));
  const dirs = [env.PATH, env.NODE_PATH, env.PYTHONPATH]
    .flatMap(value => (value ?? '').split(delimiter))
    .filter(isAbsolute);
  const programs = new Set([dirname(dirname(CLI_ENTRY))]);
  for (const dir of new Set([...dirs, dirname(process.execPath)])) {
    const real = await realOf(dir);
    if (!isInHome(real) && !isInHome(dir)) {
      continue;
    }
    programs.add(real).add(join(dirname(real), 'lib'));
    const links = await linksOf(real);
    for (const { target } of links) {
      programs.add(target).add(dirname(target));
    }
    const toJobs = [{ path: dir, target: real }, ...links].filter(
      ({ target }) =>
        shared.some(folder => folder === target || isBelow(target, folder))
    );
    result.toJobs.push(...toJobs.map(({ path }) => path));
  }

  return [...programs].filter(isInHome).toSorted((a, b) => a.length - b.length);
};

/**
 * Strips what matters in one home, but for its caches.
 *
 * @param {string} home - The home
 * @param {{ names: readonly string[], programs: string[], pass: Pass }} options
 * - What to strip besides names that start with a dot, where programs are, and
 * whose entries
 * @returns {Promise<string[]>} Its caches
 */
const stripHome = async (home, { names, programs, pass }) => {
  const others = [...pass.kept].filter(path => path !== home);
  const entries = await visit(home, { ...pass, kept: new Set(others) });
  const roots = entries.filter(path => {
    const name = basename(path);

    return name.startsWith('.') || names.includes(name);
  });
  for (const program of programs) {
    // A project can be in a folder of the list, and a program in a project.
    const known = [...roots, ...others];
    if (
      isBelow(program, home) &&
      !known.some(path => path === program || isBelow(program, path))
    ) {
      const isOurs = await stripWay(program, home, pass);
      roots.push(...(isOurs ? [program] : []));
    }
  }
  const caches = roots.filter(path => CACHES.includes(basename(path)));
  await stripTrees(
    roots.filter(path => !caches.includes(path)),
    pass
  );

  return caches;
};

/**
 * The folders of `path` projects, which jobs work in.
 *
 * @param {ModuleContext} ctx - The daemon's services
 * @returns {Promise<string[]>} The folders without links
 */
const projectFolders = async ({ services }) => {
  const projects = await services.projects.list();
  const folders = projects
    .filter(({ sourceKind }) => sourceKind === 'path')
    .map(({ source }) => realOf(String(source)));

  return Promise.all(folders);
};

/**
 * Takes write access for others from what the daemon's user runs or reads as
 * settings, in Vespiary's home and in the home of that user.
 *
 * @param {ModuleContext} ctx - The daemon's config, paths and services
 * @returns {Promise<HomeWrites | null>} What was found, or null without an
 * agent user
 */
export const takeHomeWrites = async ctx => {
  const { config, env = {}, paths } = ctx;
  const uid = process.getuid?.();
  if (!config?.executor?.agentUser || uid === undefined) {
    return null;
  }

  const own = await realOf(paths.home);
  const user = await realOf(env.HOME || paths.home);
  const info = await lstatOrNull(user);
  const homes = info?.uid === uid ? [...new Set([own, user])] : [own];
  const projects = await projectFolders(ctx);
  const folders = SHARED.map(name => join(own, name));
  const real = await Promise.all(folders.map(realOf));
  const shared = [...folders, ...real];
  /** @type {HomeWrites} */
  const result = { changed: [], foreign: [], failed: [], toJobs: [] };
  const programs = await programsOf(env, { homes, shared, result });
  const kept = new Set([...homes, ...shared, ...projects]);
  const pass = { uid, kept, result };
  const caches = [];
  for (const home of homes) {
    const names = home === own ? SETTINGS : [];
    const left = await stripHome(home, { names, programs, pass });
    caches.push(...left);
  }
  await stripTrees(caches, pass);

  return result;
};

/**
 * @param {ModuleContext} ctx - The daemon's log
 * @param {AbortSignal} signal - Ends it early
 * @returns {Promise<void>} After the longest wait for a home
 */
const waitLonger = async ({ log }, signal) => {
  try {
    await sleep(WAIT_MS, undefined, { signal, ref: false });
  } catch {
    // The home is done first.
    return;
  }
  log.warn(
    { waitedMs: WAIT_MS },
    "the home of the daemon's user has very many files: taking write access from other users goes on in the background"
  );
};

/**
 * @param {string[]} paths - Entries of a home
 * @returns {string} The names of the first ones
 */
export const named = paths =>
  paths
    .slice(0, NAMED_MAX)
    .map(path => truncate(path, 200))
    .concat(
      paths.length > NAMED_MAX ? [`${paths.length - NAMED_MAX} more`] : []
    )
    .join(', ');

/**
 * What the owner has to do about entries of another user. A job can have made
 * and named them, so the sentence is no command with their path.
 *
 * @param {string} user - The daemon's user
 * @param {string[]} foreign - The entries
 * @returns {string} The advice
 */
export const foreignAdvice = (user, foreign) =>
  `Among the programs and settings of ${user}, these belong to another user, who can change them: ${named(foreign)}. Look at each one with ls -ld. While no job runs, the owner of this server must give each one that is theirs to ${user}, and remove each one that nobody knows, as root.`;

/**
 * What the last pass found, by home: the daemon walks its home at its start,
 * and `vespiary doctor` reads this instead of walking it again.
 *
 * @type {Map<string, string[] | null>}
 */
const foundForeign = new Map();

/**
 * Keeps what a pass found.
 *
 * @param {ModuleContext} ctx - The daemon's paths
 * @param {HomeWrites | null} writes - What was found, null without an agent
 * user
 * @returns {void}
 */
export const rememberForeign = (ctx, writes) => {
  // Concurrent directory visits finish in arbitrary order. Give doctor a stable list.
  foundForeign.set(ctx.paths.home, writes ? writes.foreign.toSorted() : null);
};

/**
 * The entries of another user that the last pass found and that are still
 * there. One that is gone, or that its user now owns, is left out; no other
 * entry of the home is looked at.
 *
 * @param {ModuleContext} ctx - The daemon's paths
 * @returns {Promise<string[] | null>} The entries, null before a pass or
 * without an agent user
 */
export const foreignNow = async ctx => {
  const found = foundForeign.get(ctx.paths.home) ?? null;
  const uid = process.getuid?.();
  if (!found || uid === undefined) {
    return null;
  }
  const still = [];
  for (const path of found) {
    const info = await lstatOrNull(path);
    if (info && info.uid !== uid) {
      still.push(path);
    }
  }

  return still;
};

/**
 * Does it, logs what was open, and never throws. Called at each start, after
 * the daemon installed a program and before it starts an orchestrator's CLI. The
 * upper folders come first, and the rest of a home with very many files follows
 * while the daemon goes on.
 *
 * @param {ModuleContext} ctx - The daemon's config, paths, log and services
 * @param {(writes: HomeWrites) => Promise<void>} [report] - Tells the owner
 * @returns {Promise<void>} When it is done, or nobody need wait longer
 */
export const stripHomeWrites = async (ctx, report) => {
  const done = new AbortController();
  /** Does the work, and ends the wait. */
  const strip = async () => {
    try {
      const writes = await takeHomeWrites(ctx);
      rememberForeign(ctx, writes);
      const count = writes?.changed.length ?? 0;
      if (count > 0) {
        ctx.log.warn(
          { count, first: writes?.changed.slice(0, LOGGED_MAX) },
          "took write access for other users from files of the daemon's user"
        );
      }
      if (writes) {
        await report?.(writes);
      }
    } catch (error) {
      ctx.log.error({ err: error }, "could not look through the daemon's home");
    }
    done.abort();
  };
  await Promise.race([strip(), waitLonger(ctx, done.signal)]);
};
