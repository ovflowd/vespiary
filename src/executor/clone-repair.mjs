/**
 * Repairs a clone that a machine left damaged when it stopped. The clone also
 * holds what no host has: branches of jobs, saved commits and the lists of
 * their checkouts. So it stays where it is, only its damaged files move out of
 * it, and the host sends its objects again.
 */
import { randomUUID } from 'node:crypto';
import { mkdir, rename } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { openNoFollow } from '#core/file-entry.mjs';
import { visibleText } from '#web/lib/visible-text.mjs';

import { assertPacksMatch, isDamage, scanClone } from './clone-damage.mjs';
import { nameClone } from './clone.mjs';
import { HARDENED_GIT, OFFLINE_GIT, OWN_GIT } from './constants.mjs';
import { DamagedCloneError } from './errors.mjs';
import { fetchBranches } from './origin-fetch.mjs';
import { closeClone } from './repo-guard.mjs';

/** @import { Project } from '#services/types.d.ts' */
/** @import { GitOptions, WorkspaceContext } from './types.d.ts' */
/**
 * @typedef {object} Clone
 * @property {Project} project - Its project
 * @property {Record<string, string>} auth - The job's git credential
 * @property {(gitDir: string) => Promise<void>} [check] - What looks for damage
 * before the work
 */
/** @typedef {{ aside: string, moved: string[], lost: string[] }} Repair */

/** Refs of work that the host may not have. */
const OWN_REFS = /^refs\/(?:heads|vespiary)\//;
/** A saved commit, whose ref ends in its id. */
const SAVED = /^refs\/vespiary\/.+\/([0-9a-f]{40}|[0-9a-f]{64})$/;
const LOGGED = /^[0-9a-f]+ ([0-9a-f]{40}|[0-9a-f]{64}) /;
/** What keeps a damaged file from being moved. */
const BLOCKED = new Set(['EACCES', 'EPERM']);
const NAMED_MAX = 5;
/** Far more than one line of a ref's log. */
const LOG_TAIL_BYTES = 64 * 1024;

/** @param {WorkspaceContext} context - The workspace context
 * @param {string} repoDir - The shared clone
 * @returns {GitOptions} To read it without its host */
const offline = (context, repoDir) => {
  const at = context.at(repoDir);
  return { ...at, env: { ...at.env, ...OFFLINE_GIT } };
};

/**
 * @param {string} gitDir - The shared git dir
 * @param {string} aside - Where the damaged files go, which is kept
 * @returns {Promise<string[]>} Their names
 */
const moveAway = async (gitDir, aside) => {
  /** @type {string[]} */
  const moved = [];
  await scanClone(
    gitDir,
    async ({ path, at }) => {
      const to = join(aside, path);
      await mkdir(dirname(to), { recursive: true, mode: 0o700 });
      await rename(at, to);
      moved.push(path);
    },
    true
  );

  return moved;
};

/** @param {string} gitDir - The shared git dir
 * @param {string} ref - A branch
 * @returns {Promise<string | undefined>} Where its log last had it */
const lastLogged = async (gitDir, ref) => {
  const opened = await openNoFollow(join(gitDir, 'logs', ref), 'file');
  if (!opened) {
    return;
  }
  await using handle = opened.handle;
  // Jobs can write the log, so only its end is read.
  const tail = Buffer.alloc(Math.min(opened.size, LOG_TAIL_BYTES));
  await handle.read(tail, 0, tail.length, opened.size - tail.length);
  const text = tail.toString('latin1');

  return LOGGED.exec(text.trimEnd().split('\n').at(-1) ?? '')?.[1];
};

/**
 * @param {WorkspaceContext} context - The workspace context
 * @param {string} repoDir - The shared clone
 * @param {string[]} refs - Refs of this node whose files were broken
 * @returns {Promise<string[]>} Those that nothing tells the commit of
 */
const restoreRefs = async (context, repoDir, refs) => {
  const at = offline(context, repoDir);
  /** @type {string[]} */
  const lost = [];
  for (const ref of refs) {
    let id = SAVED.exec(ref)?.[1];
    if (!id) {
      id = await lastLogged(join(repoDir, '.git'), ref);
    }
    let there = null;
    if (id) {
      const check = [...HARDENED_GIT, 'cat-file', '-e', `${id}^{commit}`];
      there = await context.probe(check, at);
    }
    if (there === null) {
      lost.push(ref);
    } else {
      const update = [...HARDENED_GIT, 'update-ref', '--no-deref'];
      await context.run([...update, ref, String(id)], at);
    }
  }

  return lost;
};

/** @param {WorkspaceContext} context - The workspace context
 * @param {string} repoDir - The shared clone
 * @returns {Promise<string[]>} Refs of this node whose commits are gone */
const dangling = async (context, repoDir) => {
  const at = offline(context, repoDir);
  const format = '--format=%(objectname) %(refname)';
  const listed = await context.run(
    [...HARDENED_GIT, 'for-each-ref', format, 'refs/heads', 'refs/vespiary'],
    at
  );
  const refs = listed
    .split('\n')
    .filter(Boolean)
    .map(line => line.split(' '));
  const checked = await context.run(
    [...HARDENED_GIT, 'cat-file', '--batch-check'],
    { ...at, input: refs.map(([id]) => `${id}\n`).join('') }
  );

  return checked
    .split('\n')
    .flatMap((line, i) => (line.endsWith(' missing') ? [refs[i][1]] : []));
};

/**
 * @param {WorkspaceContext} context - The workspace context
 * @param {Clone} clone - The project and the job's credential
 * @returns {Promise<Repair>} What was done
 */
const repairClone = async (context, { project, auth }) => {
  const repoDir = nameClone(context, project);
  if (context.isolated) {
    await closeClone(context, repoDir);
  }
  const aside = join(repoDir, `removed-damaged-${randomUUID()}`);
  const moved = await moveAway(join(repoDir, '.git'), aside);
  const own = moved.filter(path => OWN_REFS.test(path));
  // Before the fetch, which can fail for the host's own reasons.
  const waiting = await restoreRefs(context, repoDir, own);
  await fetchBranches(context, repoDir, auth, { refetch: true });
  const unknown = await restoreRefs(context, repoDir, waiting);
  const gone = await dangling(context, repoDir);

  return { aside, moved, lost: [...unknown, ...gone] };
};

/** @param {string} name - The project
 * @param {Repair} repair - What was done
 * @returns {string} The alert about it */
const repaired = (name, { aside, moved, lost }) => {
  const kept = moved.length
    ? ` ${moved.length} damaged files are in ${aside}.`
    : '';
  const gone = lost.length
    ? ` Commits that only this node had are missing from: ${lost.slice(0, NAMED_MAX).map(visibleText).join(', ')} (${lost.length} in all).`
    : '';

  return `Repaired the damaged clone of ${name} and downloaded its objects again.${kept}${gone}`;
};

/**
 * @param {WorkspaceContext} context - The workspace context
 * @param {Clone} clone - The project and the job's credential
 * @param {unknown} error - Why the repair failed
 * @returns {Promise<DamagedCloneError>} What the job fails with
 */
const givenUp = async (context, { project }, error) => {
  const repoDir = context.paths.repo(project.name);
  const { message } = /** @type {Error} */ (error);
  const text = `The clone of ${project.name} on this node is damaged and could not be repaired: ${message.replace(/\.$/, '')}. Nothing in it was deleted. While no job of the project runs, move ${repoDir} away and the next job clones it again: branches that were never pushed stay in the old one only (${OWN_GIT})`;
  await context.cloneState({ project, state: 'damaged', text });

  return new DamagedCloneError(text, { cause: error });
};

/**
 * Runs work on a project's clone, and once more after a repair when the check
 * or Git says that the clone is damaged.
 *
 * @template T
 * @param {WorkspaceContext} context - The workspace context
 * @param {Clone} clone - The project and the job's credential
 * @param {() => Promise<T>} work - What needs the clone
 * @returns {Promise<T>} What it returned
 * @throws {DamagedCloneError} When the repair did not help
 */
export const withSoundClone = async (context, clone, work) => {
  const { project, check = assertPacksMatch } = clone;
  const gitDir = join(context.paths.repo(project.name), '.git');
  let repair;
  try {
    await check(gitDir);
    const result = await work();
    await context.cloneState({ project, state: 'sound' });
    return result;
  } catch (error) {
    if (!isDamage(error)) {
      throw error;
    }
    context.log.warn(
      { err: error, project: project.name },
      'the clone is damaged: repairing it'
    );
  }
  try {
    repair = await repairClone(context, clone);
    // A pack that still does not match would start a repair at every use.
    await assertPacksMatch(gitDir);
    const result = await work();
    return result;
  } catch (error) {
    const { code } = /** @type {NodeJS.ErrnoException} */ (error);
    if (!isDamage(error) && !BLOCKED.has(String(code))) {
      throw error;
    }
    repair = undefined;
    const failure = await givenUp(context, clone, error);
    throw failure;
  } finally {
    if (repair) {
      const text = repaired(project.name, repair);
      await context.cloneState({ project, state: 'repaired', text });
    }
  }
};
