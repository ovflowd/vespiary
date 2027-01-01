import { readdir } from 'node:fs/promises';
import { basename, join } from 'node:path';

import { ID_PREFIX } from '#core/constants.mjs';
import { isNotFound } from '#core/file-entry.mjs';

import { KV_NAMESPACE } from './constants.mjs';
import { listDirs } from './files.mjs';

/** @import { ModuleContext } from '#src/types.d.ts' */

/** The alert about a database that does not know the old files on this disk. */
const EMPTY_STORE = 'empty_store';

/** How somebody keeps the database, for the alerts that ask for it. */
export const HOW_TO_KEEP =
  'run "vespiary janitor run --apply" on this node, or choose "Clean up now" under Housekeeping on its Nodes page';

/**
 * Where a node keeps whether its files wait: `waiting`, or `accepted` once
 * somebody kept the database.
 *
 * @param {string} nodeId - The node
 * @returns {string} The key in the janitor's namespace
 */
const keyOf = nodeId => `${EMPTY_STORE}:${nodeId}`;

/**
 * Whether no files may be cleaned up on this node, because its database did not
 * know the old files there and nobody has kept it yet. The records and
 * retention settings that decide what may go are then in another database. A
 * satellite's own store never has its jobs, so it never waits.
 *
 * @param {Pick<ModuleContext, 'services' | 'nodeId' | 'config'>} ctx - The node
 * @returns {Promise<boolean>} True while somebody has to answer
 */
export const cleanupWaits = async ({ services, nodeId, config }) => {
  if (config.cluster.mode === 'satellite') {
    return false;
  }
  const answer = await services.kv.get(KV_NAMESPACE, keyOf(nodeId));

  return answer === 'waiting';
};

/**
 * Whether there are job folders here and the database knows none of the jobs.
 * Without any job folder, the files of the dashboard chat tell: one whose
 * upload it deleted is known too.
 *
 * @param {ModuleContext} ctx - The node
 * @param {string} uploadDir - Where the dashboard chat keeps its files
 * @returns {Promise<boolean>} False also when there are no such files
 */
const knowsNoFiles = async ({ services, paths }, uploadDir) => {
  const dirs = await listDirs(paths.jobsDir);
  const ids = dirs
    .map(dir => basename(dir))
    .filter(name => name.startsWith(`${ID_PREFIX.job}_`));
  if (ids.length > 0) {
    const known = await services.jobs.knowsAny(ids);

    return !known;
  }

  /** @type {string[]} */
  let names = [];
  try {
    names = await readdir(uploadDir);
  } catch (error) {
    if (!isNotFound(error)) {
      throw error;
    }
  }
  const known = await services.webChat.uploadPaths();
  const deleted = await services.webChat.deletedUploads(names);

  return (
    names.length > 0 &&
    !names.some(name => deleted.has(name) || known.has(join(uploadDir, name)))
  );
};

/**
 * Looks at start for old files that the database does not know, and holds the
 * cleanup of files until somebody answers. Later jobs do not end that.
 *
 * @param {ModuleContext} ctx - The node
 * @param {string} uploadDir - Where the dashboard chat keeps its files
 * @returns {Promise<boolean>} True while somebody has to answer
 */
export const holdUnknownFiles = async (ctx, uploadDir) => {
  const { services, nodeId, config } = ctx;
  const answer = await services.kv.get(KV_NAMESPACE, keyOf(nodeId));
  if (answer === undefined && config.cluster.mode !== 'satellite') {
    const unknown = await knowsNoFiles(ctx, uploadDir);
    if (unknown) {
      await services.kv.set(KV_NAMESPACE, keyOf(nodeId), 'waiting');
    }
  }

  return cleanupWaits(ctx);
};

/**
 * Raises the alert that asks whether to keep the database, unless it is open.
 *
 * @param {ModuleContext} ctx - The node
 * @returns {Promise<void>}
 */
export const askAboutStore = async ({ services, paths, nodeId, log }) => {
  const about = { kind: EMPTY_STORE, node: nodeId };
  const open = await services.eventsLog.hasOpenAlert(about);
  if (open) {
    return;
  }

  // The Alerts page cuts a long text, so what to do comes first.
  const text = `This database does not know the old files on this node. If it is the wrong one, stop Vespiary and set the old database again. If it is the right one, choose "Clean up now" under Housekeeping on the Nodes page. Files queued for a node then go soon, and chat files after the chat's retention time. Until then, Vespiary cleans up no files here. On the command line that is "vespiary janitor run --apply" on this node. The folders of old jobs stay either way. Jobs that were still running are stopped, and their unfinished changes are kept. The old files are in ${paths.jobsDir} and ${paths.files}.`;
  log.error(text);
  await services.eventsLog.append('alert', {
    subject: { kind: 'node', id: nodeId },
    data: { ...about, level: 'error', text },
  });
};

/**
 * Notes that somebody keeps the database, and ends the alert.
 *
 * @param {ModuleContext} ctx - The node
 * @returns {Promise<void>}
 */
export const acceptStore = async ({ services, nodeId }) => {
  await services.kv.set(KV_NAMESPACE, keyOf(nodeId), 'accepted');
  await services.eventsLog.endAlerts(
    { kind: EMPTY_STORE, node: nodeId },
    'The database was kept'
  );
};
