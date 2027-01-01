/**
 * Under disk pressure, a worktree that has to stay gives up what an install or
 * a build brings back. Its source, its commits and every other file stay, and
 * the setup command of its job runs again on the next attempt.
 */

import { rm } from 'node:fs/promises';
import { basename, join } from 'node:path';

import { HOUR_MS } from '#core/constants.mjs';
import { conflict } from '#core/errors.mjs';
import { lstatOrNull } from '#core/fs.mjs';
import { SETUP_MARKER } from '#executor/constants.mjs';

import { keep, perform } from './actions.mjs';
import { openCheckout } from './checkout.mjs';
import { RECLAIM_IDLE_HOURS } from './constants.mjs';
import { jobActive } from './job-status.mjs';
import { byLevel } from './levels.mjs';
import { neededBy } from './needed.mjs';
import { candidates, examine, removeFolder } from './regenerable.mjs';

/** @import { Pinned } from './regenerable.mjs' */
/** @import { CommandRunner, JanitorPass } from './types.d.ts' */
/** @typedef {{ path: string, bytes: number, stamp: { dev: number, ino: number } }} Found */

const WHAT = 'dependencies';

/**
 * @param {JanitorPass} pass - The running pass
 * @param {number} age - How long nothing changed in the worktree
 * @returns {boolean} Whether the disk is short enough for it to give them up
 */
const due = ({ level, idleMs }, age) =>
  level > 0 &&
  age >= Math.min(idleMs, byLevel(RECLAIM_IDLE_HOURS, level) * HOUR_MS);

/**
 * @param {unknown} error - What stopped a look at a folder
 * @returns {string | null} Why it stays, or null when it is gone, as one inside
 * a folder that just went
 */
const unreadable = error => {
  const { code, message } = /** @type {NodeJS.ErrnoException} */ (error);

  return code === 'ENOENT' ? null : message;
};

/**
 * @param {CommandRunner} git - Runs git
 * @param {Pinned} pinned - How to run it on the worktree
 * @param {string[]} paths - Candidates of one name
 * @returns {Promise<{ gone: Found[], kept: { path: string, reason: string }[] }>}
 * Those that may go, and those that stay with a reason
 */
const sort = async (git, pinned, paths) => {
  /** @type {Found[]} */
  const gone = [];
  /** @type {{ path: string, reason: string }[]} */
  const kept = [];
  for (const path of paths) {
    try {
      const found = await examine(git, pinned, path);
      if (found?.reason === null) {
        gone.push({ path, bytes: found.bytes, stamp: found.stamp });
      } else if (found) {
        kept.push({ path, reason: found.reason });
      }
    } catch (error) {
      const reason = unreadable(error);
      if (reason) {
        kept.push({ path, reason });
      }
    }
  }

  return { gone, kept };
};

/**
 * Deletes folders that were examined, each one that can be.
 *
 * @param {JanitorPass} pass - The running pass
 * @param {string} dir - The worktree
 * @param {Found[]} folders - What to delete
 * @returns {Promise<void>}
 * @throws The first failure, once all were tried
 */
const remove = async (pass, dir, folders) => {
  const id = basename(dir);
  const active = await jobActive(pass, id);
  if (active) {
    throw conflict('its job started again');
  }

  // First, so that a removal cut off half way does not skip the setup.
  await rm(join(pass.paths.job(id).dir, SETUP_MARKER), { force: true });
  /** @type {unknown[]} */
  const failures = [];
  for (const { path, stamp } of folders) {
    try {
      await removeFolder({ dir, path }, stamp);
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length) {
    throw failures[0];
  }
};

/**
 * One action for all folders of a name in a worktree that go, and one for those
 * that stay: a tree can hold thousands, more than a report carries.
 *
 * @param {JanitorPass} pass - The running pass
 * @param {{ pinned: Pinned, name: string, paths: string[], hours: number }} group
 * - How git runs on the worktree, the folders and how long it sat idle
 * @param {CommandRunner} git - Runs git
 * @returns {Promise<void>}
 */
const reclaimNamed = async (pass, { pinned, name, paths, hours }, git) => {
  const dir = pinned.cwd;
  const { gone, kept } = await sort(git, pinned, paths);
  const [first] = kept;
  if (first) {
    const more = kept.length > 1 ? ` (and ${kept.length - 1} more)` : '';
    keep(pass, {
      what: WHAT,
      path: join(dir, first.path),
      bytes: 0,
      note: `kept: ${first.reason}${more}`,
    });
  }

  if (!gone.length) {
    return;
  }

  const bytes = gone.reduce((sum, folder) => sum + folder.bytes, 0);
  const which = gone.length > 1 ? `${gone.length} ${name} folders, ` : '';
  const path = gone.length > 1 ? dir : join(dir, gone[0].path);
  const note = `${which}idle ${hours}h, ignored by Git: the next attempt installs or builds again`;
  await perform(pass, { what: WHAT, path, bytes, note }, () =>
    remove(pass, dir, gone)
  );
};

/**
 * Frees what can be brought back in a worktree of a job that does not run.
 *
 * @param {JanitorPass} pass - The running pass
 * @param {{ dir: string, commonDir: string | null, age: number }} worktree - The
 * worktree, its repository's git dir and how long it sat idle
 * @param {CommandRunner} git - Runs git
 * @returns {Promise<void>}
 */
export const reclaim = async (pass, { dir, commonDir, age }, git) => {
  if (!commonDir || !due(pass, age)) {
    return;
  }

  const gitFile = await lstatOrNull(join(dir, '.git'));
  if (!gitFile?.isFile()) {
    return;
  }

  const opened = await openCheckout(pass, { dir, commonDir }, git);
  if (opened.reason !== null) {
    return;
  }

  const paths = await candidates(git, opened.pinned);
  if (!paths.length) {
    return;
  }

  const needed = await neededBy(pass, basename(dir));
  if (needed) {
    keep(pass, {
      what: WHAT,
      path: dir,
      bytes: 0,
      note: `kept: ${needed}`,
    });
    return;
  }

  const hours = Math.floor(age / HOUR_MS);
  const { pinned } = opened;
  for (const [name, same] of Map.groupBy(paths, path => basename(path))) {
    await reclaimNamed(pass, { pinned, name, paths: same, hours }, git);
  }
};
