/**
 * `vespiary restore`: puts a backup in place of the database of a stopped
 * node, without bringing back the access taken away since it was made, and
 * without running again what may have run.
 */
import {
  chmod,
  mkdtemp,
  readdir,
  realpath,
  rename,
  rm,
} from 'node:fs/promises';
import { join } from 'node:path';

import { conflict, forbidden, hasErrorCode, invalid } from '#core/errors.mjs';
import { pathExistsSync } from '#core/file-entry.mjs';
import { webUploadDir } from '#messaging/web-chat.mjs';
import {
  assertKeys,
  confineUploads,
  endAccess,
  holdWork,
  keepRights,
  readCurrent,
} from '#services/restore-access.mjs';
import { keepSettings, settingsToAsk } from '#services/restore-settings.mjs';
import {
  liveNodes,
  otherMembers,
  recordStoreAudit,
} from '#services/store-move.mjs';
import { copyToSqliteFile } from '#store/backup-copy.mjs';
import { copySnapshot } from '#store/copy.mjs';
import { openStore } from '#store/index.mjs';
import { migrate } from '#store/migrate.mjs';
import { isMarkedMoved, readMovedNote } from '#store/moved.mjs';

import { freshDatabase, openBackup } from './backup-file.mjs';
import {
  createPrivateFile,
  freeName,
  keepAs,
  putInPlace,
  removeDatabase,
} from './files.mjs';
import { assertStopped, openExisting } from './offline.mjs';
import { removeRecord } from './record.mjs';
import { storeName } from './target.mjs';
import { verifySealed } from './verify.mjs';

/** @import { CurrentState } from '#services/restore-types.d.ts' */
/** @import { Fresh } from './backup-file.mjs' */
/** @import { Store } from '#store/types.d.ts' */
/** @import { OfflineNode, RestoreOptions, RestoreResult } from './types.d.ts' */

/**
 * @typedef {object} Current
 * @property {CurrentState | null} known - Its rights and settings, or null where
 * there is no database, or it cannot tell and may be discarded
 * @property {string | null} kept - Where the database as it is now stays
 */

/** The folders of copies of a backup, removed with them. */
const WORK_DIR = 'restore-';

/**
 * Reads the SQLite database in use through a copy of it brought up to this
 * version, so the one that is kept stays as it is.
 *
 * @param {Store} current - The database, held alone
 * @param {string} folder - A folder for the copy
 * @returns {Promise<CurrentState>} Its rights and settings
 */
const readCopy = async (current, folder) => {
  const copy = join(folder, 'current.db');
  await createPrivateFile(copy);
  await current.backup(copy);
  const store = openStore({ driver: 'sqlite', path: copy });

  try {
    await migrate(store);
    const known = await readCurrent(store);

    return known;
  } finally {
    await store.close();
  }
};

/**
 * Without what the database in use holds, a restore would bring back what was
 * taken away, so it goes on without only when told to.
 *
 * @param {unknown} error - Why it cannot be read
 * @returns {Error} What to say
 */
const cannotRead = error =>
  conflict(
    `cannot read the database in use: ${/** @type {Error} */ (error).message.replace(/\.$/, '')}. If it is damaged, --discard-current restores over it, and nothing then tells what was taken away since the backup.`,
    undefined,
    error
  );

/**
 * Copies the backup over a store, and ends what must not come back.
 *
 * @param {OfflineNode} node - The node
 * @param {{ source: Store, target: Store, known: CurrentState | null, replace: boolean, fresh: Fresh, options: RestoreOptions }} restore
 * - The backup, the database and what is known of it
 * @returns {Promise<Pick<RestoreResult, 'copied' | 'opened' | 'unreadable' | 'access' | 'held' | 'rights' | 'settings'>>}
 * What was done
 */
const copyBack = async (node, restore) => {
  const { source, target, known, replace, fresh, options } = restore;
  let opened = 0;
  /** @type {string[]} */
  let unreadable = [];
  /** @type {RestoreResult['access']} */
  let access = null;
  /** @type {RestoreResult['rights']} */
  let kept = null;
  /** @type {RestoreResult['held']} */
  let held = {
    approvals: 0,
    standing: 0,
    jobs: 0,
    queues: 0,
    pools: 0,
    rollouts: 0,
  };
  /** @type {string[]} */
  let settings = [];

  /**
   * Checks and changes the restored database before it counts.
   *
   * @param {Store} db - The database, inside the copy's transaction
   * @returns {Promise<void>}
   */
  const finish = async db => {
    await assertKeys(db);
    const found = await verifySealed(
      db,
      node.secrets,
      options.acceptUnreadable
    );
    ({ opened, unreadable } = found);

    if (!options.keepAccess) {
      access = await endAccess(db);

      if (known) {
        kept = await keepRights(db, known);
      }
    }

    // With the access kept too: what ran or was used since is not known.
    held = await holdWork(db, Date.now());
    await confineUploads(db, webUploadDir(node.paths));

    if (known?.inUse) {
      settings = await keepSettings(db, known);
    } else {
      const names = await settingsToAsk(db, fresh.settings);

      if (names.length > 0) {
        await options.askSettings(names);
      }
    }

    await recordStoreAudit(db, 'store.restore', {
      keptAccess: Boolean(options.keepAccess),
    });
  };
  const copied = await copySnapshot(source, target, { replace, finish });

  return { copied, opened, unreadable, access, held, rights: kept, settings };
};

/**
 * Restores into a SQLite database: a new file, which takes the place of the
 * old one in one step once complete. The old one stays under another name.
 *
 * @param {OfflineNode} node - The node
 * @param {Store} source - The backup
 * @param {{ folder: string, fresh: Fresh, options: RestoreOptions }} restore
 * - A folder for copies, what a new database has, and what may come back
 * @returns {Promise<Omit<RestoreResult, 'into'>>} What was done
 */
const restoreSqlite = async (node, source, { folder, fresh, options }) => {
  const configured = String(node.config.store.url);
  const found = pathExistsSync(configured);
  let path = configured;
  if (found) {
    path = await realpath(configured);
  }
  const note = found ? readMovedNote(path) : null;

  // Restored over, it would be in use beside the one that was moved to.
  if (note) {
    throw conflict(note);
  }

  /** @type {Store | null} */
  let current = null;
  /** @type {CurrentState | null} */
  let known = null;

  if (found) {
    try {
      current = await openExisting(node.config.store);
      known = await readCopy(current, folder);
    } catch (error) {
      // A damaged database is a reason to restore.
      if (!options.discardCurrent) {
        await current?.close();

        throw cannotRead(error);
      }
    }
  }

  const building = `${path}.restoring`;
  await removeDatabase(building);
  const target = openStore({ driver: 'sqlite', path: building });

  try {
    const result = await copyBack(node, {
      source,
      target,
      known,
      replace: false,
      fresh,
      options,
    });
    await target.close();
    // With all of it in the one file, under the lock still held.
    await current?.exec('PRAGMA journal_mode = DELETE');
    await assertStopped(node.config);
    let kept = null;

    if (found) {
      kept = freeName(stamp => `${path}.before-restore-${stamp}`);
      await keepAs(path, kept);
    } else {
      // What is left beside a database that is gone belongs to no new one.
      await rm(`${path}-wal`, { force: true });
      await rm(`${path}-journal`, { force: true });
    }

    await putInPlace(building, path);

    return { ...result, kept };
  } finally {
    await target.close();
    await current?.close();
    await removeDatabase(building);
  }
};

/**
 * Refuses to replace a database that other nodes may be writing.
 *
 * @param {OfflineNode} node - The node
 * @param {Store} current - The database
 * @param {RestoreOptions} options - Whether they are stopped
 * @returns {Promise<void>}
 */
const assertAlone = async ({ nodeId }, current, { membersStopped }) => {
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

/**
 * Keeps the PostgreSQL database as it is now in a SQLite file, before the
 * restore replaces it.
 *
 * @param {OfflineNode} node - The node
 * @param {Store} current - The database
 * @param {RestoreOptions} options - Whether it may be lost
 * @returns {Promise<Current>} Its rights, and the copy
 */
const keepCurrent = async (node, current, options) => {
  const { discardCurrent } = options;
  const file = freeName(stamp =>
    join(node.config.home, `before-restore-${stamp}.db`)
  );
  // Named so only once it is whole.
  const part = `${file}.part`;
  /** @type {string | null} */
  let kept = null;

  try {
    const marked = await isMarkedMoved(current);

    // Restored over, it would be in use beside the one that was moved to.
    if (marked) {
      throw forbidden(
        'Vespiary moved away from this database: set the one in use in config.yaml (store), or see vespiary store undo'
      );
    }

    const found = await current.get(
      "SELECT to_regclass('schema_migrations') AS found"
    );

    // A new database has nothing to keep.
    if (!found?.found) {
      return { known: null, kept };
    }

    // Before anything changes: another node may be on an older version.
    await assertAlone(node, current, options);
    await migrate(current);
    await rm(part, { force: true });
    await createPrivateFile(part);
    await copyToSqliteFile(current, part);
    await chmod(part, 0o600);
    await rename(part, file);
    kept = file;
    const known = await readCurrent(current);

    return { known, kept };
  } catch (error) {
    await rm(part, { force: true });

    if (hasErrorCode(error, 'E_FORBIDDEN')) {
      throw error;
    }

    if (!discardCurrent) {
      throw cannotRead(error);
    }

    return { known: null, kept };
  }
};

/**
 * Restores into PostgreSQL, in one transaction.
 *
 * @param {OfflineNode} node - The node
 * @param {Store} source - The backup
 * @param {{ fresh: Fresh, options: RestoreOptions }} restore - What a new
 * database has, and what may come back
 * @returns {Promise<Omit<RestoreResult, 'into'>>} What was done
 */
const restorePostgres = async (node, source, { fresh, options }) => {
  const target = openStore({
    driver: 'postgres',
    url: String(node.config.store.url),
  });

  try {
    const { known, kept } = await keepCurrent(node, target, options);
    // A daemon started meanwhile would lose what it wrote.
    await assertStopped(node.config);
    const result = await copyBack(node, {
      source,
      target,
      known,
      replace: true,
      fresh,
      options,
    });

    return { ...result, kept };
  } finally {
    await target.close();
  }
};

/**
 * Puts a backup in place of the database of a stopped node.
 *
 * @param {OfflineNode} node - The node
 * @param {RestoreOptions} options - The backup, and what may come back
 * @returns {Promise<RestoreResult>} What was done
 */
export const restoreStore = async (node, options) => {
  const { config, paths } = node;
  const { driver, url } = config.store;

  if (driver === 'sqlite' && pathExistsSync(options.file)) {
    const file = await realpath(options.file);
    let own;
    if (pathExistsSync(String(url))) {
      own = await realpath(String(url));
    }

    if (file === own) {
      throw invalid('that is the database itself, not a backup of it');
    }
  }

  // A restore that was killed left its copy, with all that the backup holds.
  const names = await readdir(paths.run);

  for (const name of names) {
    if (name.startsWith(WORK_DIR)) {
      await rm(join(paths.run, name), { recursive: true, force: true });
    }
  }

  const folder = await mkdtemp(join(paths.run, WORK_DIR));

  try {
    const fresh = await freshDatabase();
    const source = await openBackup(options.file, { folder, fresh });
    const restore = { folder, fresh, options };

    try {
      const result = await (driver === 'sqlite'
        ? restoreSqlite(node, source, restore)
        : restorePostgres(node, source, restore));
      // A move from before is not to be undone over what was restored.
      await removeRecord(config.home);

      return { ...result, into: storeName(config.store) };
    } finally {
      await source.close();
    }
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
};
