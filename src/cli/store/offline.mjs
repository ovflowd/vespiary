/**
 * What moving and restoring a database need of a node: its config and master
 * key, run by the daemon's user while the daemon is stopped.
 */
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { loadBootstrapConfig } from '#config/bootstrap.mjs';
import { conflict, forbidden, invalid } from '#core/errors.mjs';
import { isNotFound, pathExistsSync } from '#core/file-entry.mjs';
import { socketAnswers } from '#core/net.mjs';
import { ensureNodeId } from '#core/node-id.mjs';
import { createPaths, ensureHomeDirs } from '#core/paths.mjs';
import { createSecrets, loadMasterKey } from '#core/secrets.mjs';
import { liveNodes, otherMembers } from '#services/store-move.mjs';
import { openStore } from '#store/index.mjs';
import { readMovedNote } from '#store/moved.mjs';

/** @import { BootstrapConfig } from '#config/types.d.ts' */
/** @import { Store } from '#store/types.d.ts' */
/** @import { OfflineNode, OfflineOptions } from './types.d.ts' */

/**
 * Refuses another user than the one who owns the data: the files made here
 * are the daemon's, and only its user reaches PostgreSQL over the socket.
 *
 * @param {string} home - The data directory
 * @returns {Promise<void>}
 */
const assertOwnHome = async home => {
  try {
    const { uid } = await stat(home);

    if (process.getuid && uid !== process.getuid()) {
      throw forbidden(
        `run this as the user Vespiary runs as, who owns ${home}`
      );
    }
  } catch (error) {
    if (!isNotFound(error)) {
      throw error;
    }
  }
};

/**
 * Refuses to go on while the daemon answers.
 *
 * @param {BootstrapConfig} config - The bootstrap config
 * @returns {Promise<void>}
 */
export const assertStopped = async config => {
  const running = await socketAnswers(config.socket);

  if (running) {
    throw conflict(
      `Vespiary is running for ${config.home}: stop it first (as a service: systemctl stop vespiary.socket vespiary)`
    );
  }
};

/**
 * Loads the master key, which is never made here: another key than the
 * daemon's would open nothing.
 *
 * @param {BootstrapConfig['masterKey']} source - Where it is
 * @param {NodeJS.ProcessEnv} env - The environment
 * @returns {Promise<ReturnType<typeof createSecrets>>} The key, ready to use
 */
const readSecrets = async (source, env) => {
  if ('file' in source && !pathExistsSync(source.file)) {
    throw invalid(
      `the master key ${source.file} is missing: put it back first`
    );
  }

  const { key } = await loadMasterKey(source, env);

  return createSecrets(key);
};

/**
 * Keeps a second move, undo or restore of the same node out. The lock is
 * SQLite's own, which ends with the process however that ends.
 *
 * @param {string} home - The data directory
 * @returns {() => void} Ends it
 */
export const lockOffline = home => {
  const lock = new DatabaseSync(join(home, 'offline.lock'));

  try {
    lock.exec('PRAGMA locking_mode = EXCLUSIVE');
    lock.exec('BEGIN EXCLUSIVE');
  } catch (error) {
    lock.close();

    throw conflict(
      'another vespiary store or restore command is running for this node',
      undefined,
      error
    );
  }

  return () => lock.close();
};

/**
 * The config, key and node of a stopped daemon.
 *
 * @param {OfflineOptions} options - The environment and where the config is
 * @returns {Promise<OfflineNode>} The node
 */
export const openOffline = async ({ env, home, configFile }) => {
  const config = await loadBootstrapConfig({ env, home, configFile });
  await assertOwnHome(config.home);
  await assertStopped(config);
  const paths = createPaths(config.home);
  await ensureHomeDirs(paths);
  const secrets = await readSecrets(config.masterKey, env);
  const nodeId = await ensureNodeId(paths.nodeId);
  const unlock = lockOffline(paths.home);

  return { config, env, paths, nodeId, secrets, [Symbol.dispose]: unlock };
};

/**
 * Opens a store that exists. A SQLite database is locked against every other
 * program until it is closed, and one that another program has open is
 * refused.
 *
 * @param {BootstrapConfig['store']} store - Which one
 * @returns {Promise<Store>} The store
 */
export const openExisting = async ({ driver, url }) => {
  if (driver === 'postgres') {
    return openStore({ driver, url });
  }

  const path = String(url);

  if (!pathExistsSync(path)) {
    throw invalid(`there is no database at ${path}`);
  }

  const note = readMovedNote(path);

  if (note) {
    throw conflict(note);
  }

  const opened = openStore({ driver, path });

  try {
    await opened.exec('PRAGMA locking_mode = EXCLUSIVE');
    await opened.tx(async () => {});
  } catch (error) {
    await opened.close();

    throw conflict(
      `cannot use ${path} alone: ${/** @type {Error} */ (error).message}. Stop every program that has it open.`,
      undefined,
      error
    );
  }

  return opened;
};

/**
 * Refuses to replace a database that other nodes may be writing.
 *
 * @param {OfflineNode} node - The node
 * @param {Store} current - The database
 * @param {{ membersStopped?: boolean }} options - Whether they are stopped
 * @returns {Promise<void>}
 */
export const assertAlone = async ({ nodeId }, current, { membersStopped }) => {
  const live = await liveNodes(current, nodeId);

  if (live.length > 0) {
    throw forbidden(
      `${live.join(', ')} still uses this database: stop Vespiary there, wait half a minute, and run this again`
    );
  }

  const members = await otherMembers(current, nodeId);

  if (members.length > 0 && !membersStopped) {
    throw forbidden(
      `other nodes keep their data in this database (${members.join(', ')}): stop Vespiary on each, then add --members-stopped`
    );
  }
};
