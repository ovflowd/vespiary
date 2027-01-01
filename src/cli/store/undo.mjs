/**
 * `vespiary store undo`: goes back to the database from before the last move,
 * while the new one has not been used. Every step can be done again, so it may
 * be run again after it was stopped.
 */
import { rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { loadBootstrapConfig } from '#config/bootstrap.mjs';
import { conflict, notFound } from '#core/errors.mjs';
import { pathExistsSync } from '#core/file-entry.mjs';
import { readFileOrNull } from '#core/fs.mjs';
import { sameJson } from '#core/same-json.mjs';
import { readUse } from '#services/store-move.mjs';
import { newBackup } from '#store/backup-library.mjs';
import { openStore } from '#store/index.mjs';
import {
  isMarkedMoved,
  markMoved,
  readMovedNote,
  unmarkMoved,
  writeMovedNote,
} from '#store/moved.mjs';

import { restoreConfig } from './config-file.mjs';
import { putInPlace, removeDatabase, sealStore, unsealTo } from './files.mjs';
import { openExisting } from './offline.mjs';
import { readRecord, removeRecord, writeRecord } from './record.mjs';
import { parseStore, sameStore, storeName } from './target.mjs';

/** @import { BootstrapConfig } from '#config/types.d.ts' */
/** @import { Store } from '#store/types.d.ts' */
/** @import { MoveRecord, OfflineNode, StoreSpec } from './types.d.ts' */

/**
 * The database the last move made.
 *
 * @param {OfflineNode} node - The node
 * @param {MoveRecord} record - The move
 * @returns {Promise<StoreSpec>} The store
 */
const madeBy = async ({ config, env }, { to }) => {
  const made = await parseStore(to.written ?? 'sqlite', {
    home: config.home,
    cwd: config.home,
    env,
  });

  return made;
};

/**
 * Whether an earlier try to move to a store was cut short, or the environment
 * still names the database from before it: config.yaml is as it was then.
 *
 * @param {OfflineNode} node - The node
 * @param {MoveRecord} record - The last move
 * @param {StoreSpec} to - Where this move goes
 * @returns {Promise<boolean>} True when it is to be taken back first
 */
export const interrupted = async ({ config }, record, to) => {
  const { written, before } = record.config;
  const same =
    record.to.driver === to.driver &&
    record.to.written === to.written &&
    record.from === config.store.driver;

  if (!same || !written) {
    return same;
  }

  const now = await readFileOrNull(config.configFile);

  return now === before;
};

/**
 * The store that config.yaml named before the move.
 *
 * @param {OfflineNode} node - The node
 * @param {MoveRecord} record - The move
 * @returns {Promise<BootstrapConfig['store']>} The store
 */
const storeBefore = async ({ config, env, paths }, { config: change }) => {
  if (!change.written) {
    return config.store;
  }

  const file = join(paths.run, 'undo-config.yaml');

  try {
    await writeFile(file, change.before ?? '', { mode: 0o600 });
    const { store } = await loadBootstrapConfig({
      env,
      home: config.home,
      configFile: file,
    });

    return store;
  } finally {
    await rm(file, { force: true });
  }
};

/**
 * Refuses to take the new database out of use when the old one is gone: the
 * node would be left with neither. Refuses too where the old path holds another
 * database, as the old one would be removed for it.
 *
 * @param {BootstrapConfig['store']} old - The old store
 * @param {MoveRecord} record - The move
 * @returns {Promise<void>}
 */
const assertOldThere = async (old, { kept, path, inode }) => {
  let there;

  if (kept && path) {
    const held = pathExistsSync(path) && !readMovedNote(path);
    there = pathExistsSync(kept) || held;

    // A move cut short leaves the old database and the backup made of it.
    if (held && pathExistsSync(kept)) {
      const info = await stat(path);

      if (info.ino !== inode?.ino || info.dev !== inode.dev) {
        throw conflict(
          `${path} holds another database than the one moved from, which is ${kept}: move it away first`
        );
      }
    }
  } else {
    const store = openStore({ driver: 'postgres', url: String(old.url) });

    try {
      const row = await store.get(
        "SELECT to_regclass('schema_migrations') AS found"
      );
      there = Boolean(row?.found);
    } finally {
      await store.close();
    }
  }

  if (!there) {
    throw conflict(
      `the database from before the move (${kept ?? storeName(old)}) is gone: there is nothing to go back to`
    );
  }
};

/**
 * Refuses a database that a daemon has run on since the move.
 *
 * @param {Store} store - The database the move made
 * @param {MoveRecord} record - The move
 * @returns {Promise<void>}
 */
const assertNotUsed = async (store, { use }) => {
  const now = await readUse(store);

  if (!sameJson(now, use)) {
    throw conflict(
      'Vespiary has run on the new database since the move. To go back and keep what is new, stop it and run vespiary store move with the old database.'
    );
  }
};

/**
 * Takes a SQLite database that a move made out of use: keeps it encrypted,
 * and leaves a note.
 *
 * @param {OfflineNode} node - The node
 * @param {StoreSpec} made - The store
 * @param {{ old: BootstrapConfig['store'], record: MoveRecord }} move - Where
 * the data is from now on, and the move
 * @returns {Promise<string | null>} The backup of it, or null when there is
 * none
 */
const setAsideFile = async (node, made, { old, record }) => {
  const path = String(made.url);

  // A move cut short left none, or an earlier run of this put a note there.
  if (!pathExistsSync(path) || readMovedNote(path)) {
    return null;
  }

  const store = await openExisting(made);

  try {
    await assertNotUsed(store, record);
    await store.exec('PRAGMA journal_mode = DELETE');
    const { path: aside } = await newBackup(node.config.home, 'undone');
    await sealStore(node, store, aside);
    await writeMovedNote(path, { kept: aside, to: storeName(old) });

    return aside;
  } finally {
    await store.close();
  }
};

/**
 * Opens the old database that was kept encrypted, before anything changes. Its
 * new file is noted first, so that a stop right after it is in place finds it.
 *
 * @param {OfflineNode} node - The node
 * @param {MoveRecord} record - The move
 * @returns {Promise<string | null>} The plain file, or null where the old
 * database needs none
 */
const openKept = async (node, record) => {
  const { kept, path } = record;

  if (!kept || !path || !pathExistsSync(kept)) {
    return null;
  }

  // Cut short before the note: the old database is still where it was.
  if (pathExistsSync(path) && !readMovedNote(path)) {
    return null;
  }

  const plain = `${path}.undoing`;
  await unsealTo(node, kept, plain);
  const info = await stat(plain);
  await writeRecord(node.config.home, {
    ...record,
    inode: { dev: info.dev, ino: info.ino },
  });

  return plain;
};

/**
 * Takes a PostgreSQL database that a move made out of use.
 *
 * @param {StoreSpec} made - The store
 * @param {MoveRecord} record - The move
 * @returns {Promise<boolean>} Whether it holds what that move wrote and nothing
 * since, so that another try may empty it
 */
const markMade = async ({ url }, record) => {
  const store = openStore({ driver: 'postgres', url: String(url) });

  try {
    const marked = await isMarkedMoved(store);
    const found = await store.get(
      "SELECT to_regclass('schema_migrations') AS found"
    );

    // A move cut short before its copy committed left nothing there.
    if (!marked && !found?.found) {
      return false;
    }

    if (marked) {
      const now = await readUse(store);

      return sameJson(now, record.use);
    }

    await assertNotUsed(store, record);
    await store.tx(markMoved);

    return true;
  } finally {
    await store.close();
  }
};

/**
 * Makes the old database the one that was not moved from.
 *
 * @param {BootstrapConfig['store']} old - The old store
 * @param {MoveRecord} record - The move
 * @param {string | null} plain - The old database, opened from its backup
 * @returns {Promise<void>}
 */
const bringBack = async (old, { kept, path }, plain) => {
  if (kept && path) {
    if (plain) {
      await putInPlace(plain, path);
    }

    // It holds nothing that the database now in place does not.
    await rm(kept, { force: true });

    return;
  }

  const store = openStore({ driver: 'postgres', url: String(old.url) });

  try {
    const marked = await isMarkedMoved(store);

    if (marked) {
      await store.tx(unmarkMoved);
    }
  } finally {
    await store.close();
  }
};

/**
 * Goes back to the database from before the last move.
 *
 * @param {OfflineNode} node - The node
 * @returns {Promise<{ from: string, to: string, aside: string | null,
 * emptiable: boolean }>} The database in use before and after, where the unused
 * one went, and whether a move may empty it
 */
export const undoMove = async node => {
  const { config } = node;
  const record = await readRecord(config.home);

  if (!record) {
    throw notFound('there is no move to undo');
  }

  const made = await madeBy(node, record);
  const { written, reason, before } = record.config;
  const named = sameStore(config.store, made);
  const text = await readFileOrNull(config.configFile);
  const restored = written && text === before;

  if (written && !named && !restored) {
    throw conflict(
      'config.yaml names another database than the last move made: nothing to undo'
    );
  }

  if (!written && named) {
    throw conflict(
      `name the old database again first, as ${reason}, then run this`
    );
  }

  const old = await storeBefore(node, record);
  await assertOldThere(old, record);
  const plain = await openKept(node, record);
  // The new one is marked first: from here on, at most the old one starts.
  let aside = null;
  let emptiable = false;

  if (made.driver === 'sqlite') {
    aside = await setAsideFile(node, made, { old, record });
  } else {
    emptiable = await markMade(made, record);
  }

  await bringBack(old, record, plain);

  if (written) {
    await restoreConfig(config.configFile, before);
  }

  if (made.driver === 'sqlite') {
    const path = String(made.url);
    await removeDatabase(`${path}.moving`);

    // Nothing names it any more.
    if (path !== record.path && readMovedNote(path)) {
      await rm(path);
    }
  }

  await removeRecord(config.home);

  return { from: storeName(made), to: storeName(old), aside, emptiable };
};
