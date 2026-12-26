import { readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';

import { FILES_QUEUE_NS, HOLD_MS } from '#cluster/files/constants.mjs';
import { DAY_MS, HOUR_MS } from '#core/constants.mjs';
import { isNotFound } from '#core/file-entry.mjs';
import { lstatOrNull } from '#core/fs.mjs';

import { perform } from './actions.mjs';
import { listDirs } from './files.mjs';

/** @import { JanitorPass } from './types.d.ts' */

/**
 * How long a file staged for a drop may wait: an approval waits a day at
 * most, so one older than two was never sent.
 */
const STAGED_DROP_MS = 2 * DAY_MS;

/** A fetch or a queued drop left half-written is gone after a day. */
const LEFTOVER_MS = DAY_MS;

/**
 * @typedef {object} FolderRule
 * @property {string} what - The action's name in the report
 * @property {number} maxAgeMs - How old a file may get
 * @property {(name: string) => boolean} [keep] - Files to leave alone
 * @property {boolean} [wholeParts] - `.part` files are kept as long as the
 * rest: a held drop's bytes, not a leftover
 */

/**
 * Deletes the regular files of one folder that are older than its rule
 * allows; a `.part` left by a fetch that never finished goes after a day.
 * Links, folders and files a process uses are left alone.
 *
 * @param {JanitorPass} pass - The running pass
 * @param {string} dir - The folder
 * @param {FolderRule} rule - What goes
 * @returns {Promise<void>}
 */
const cleanFolder = async (pass, dir, rule) => {
  let names;

  try {
    names = await readdir(dir);
  } catch (error) {
    if (isNotFound(error)) {
      return;
    }

    throw error;
  }

  for (const name of names) {
    const path = join(dir, name);
    const info = await lstatOrNull(path);

    if (!info?.isFile() || pass.busy.has(path) || rule.keep?.(name)) {
      continue;
    }

    const maxAgeMs =
      name.endsWith('.part') && !rule.wholeParts
        ? Math.min(LEFTOVER_MS, rule.maxAgeMs)
        : rule.maxAgeMs;
    const age = pass.now - info.mtimeMs;

    if (age <= maxAgeMs) {
      continue;
    }

    await perform(
      pass,
      {
        what: rule.what,
        path,
        bytes: info.size,
        note: `${Math.floor(age / HOUR_MS)}h old`,
      },
      () => rm(path, { force: true })
    );
  }
};

/**
 * The files node sharing leaves on this node: copies fetched from nodes
 * (`files/nodes/<node>/`, kept `janitor.nodeFilesRetentionDays`, less under
 * pressure), files staged for a drop that was never sent, drops held for
 * the person on this node past their week, and the bytes of queued drops
 * the queue no longer knows. The nodes still have the
 * originals; drops waiting in the queue or for a person on a node are kept.
 *
 * @param {JanitorPass} pass - The running pass
 * @returns {Promise<void>}
 */
export const cleanNodeFiles = async pass => {
  const root = pass.paths.files;
  const nodeDirs = await listDirs(join(root, 'nodes'));

  for (const dir of nodeDirs) {
    await cleanFolder(pass, dir, {
      what: 'node-file',
      maxAgeMs: pass.nodeFilesDays * DAY_MS,
    });
  }

  await cleanFolder(pass, join(root, 'staging', 'puts'), {
    what: 'staged-drop',
    maxAgeMs: STAGED_DROP_MS,
  });

  // Holds go after a week when someone lists them; this sweeps the ones
  // nobody looked at, a day later so a listing always wins.
  await cleanFolder(pass, join(root, 'staging', 'held'), {
    what: 'held-drop',
    maxAgeMs: HOLD_MS + DAY_MS,
    wholeParts: true,
  });

  const queued = await pass.services.kv.keys(FILES_QUEUE_NS);
  const waiting = new Set(queued);

  /**
   * Whether a queued drop's bytes still belong to the queue.
   *
   * @param {string} name - The file's name, the queued drop's id
   * @returns {boolean} True while the drop waits
   */
  const stillQueued = name => waiting.has(name);

  await cleanFolder(pass, join(root, 'staging', 'queued'), {
    what: 'queued-drop',
    maxAgeMs: LEFTOVER_MS,
    keep: stillQueued,
  });
};
