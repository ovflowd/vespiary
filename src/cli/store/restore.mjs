/**
 * `vespiary restore`: puts a backup in place of the database of a stopped
 * node, without bringing back the access taken away since it was made, and
 * without running again what may have run.
 */
import { mkdtemp, readdir, realpath, rm } from 'node:fs/promises';
import { join } from 'node:path';

import { conflict, forbidden, hasErrorCode, invalid } from '#core/errors.mjs';
import { pathExistsSync } from '#core/file-entry.mjs';
import { webUploadDir } from '#messaging/web-chat.mjs';
import {
  assertKeys,
  confineUploads,
  endAccess,
  holdWork,
  keepOwners,
  keepRights,
  readCurrent,
} from '#services/restore-access.mjs';
import { pruneSecrets } from '#services/restore-credentials.mjs';
import {
  isEmptyInstallation,
  keepOffered,
  readOffered,
} from '#services/restore-offer.mjs';
import { keepRunning } from '#services/restore-running.mjs';
import { keepSettings, settingsToAsk } from '#services/restore-settings.mjs';
import { recordStoreAudit } from '#services/store-move.mjs';
import { ensureBackupKey, readBackupKey } from '#store/backup-key.mjs';
import { newBackup, sealTo } from '#store/backup-library.mjs';
import { copySnapshot } from '#store/copy.mjs';
import { openStore } from '#store/index.mjs';
import { migrate } from '#store/migrate.mjs';
import { isMarkedMoved, readMovedNote } from '#store/moved.mjs';
import { markWriter } from '#store/postgres-cache.mjs';

import { freshDatabase, openBackup } from './backup-file.mjs';
import {
  createPrivateFile,
  putInPlace,
  removeDatabase,
  sealStore,
  WORK_DIR,
} from './files.mjs';
import { assertStopped, openExisting, assertAlone } from './offline.mjs';
import { removeRecord } from './record.mjs';
import { storeName } from './target.mjs';
import { verifySealed } from './verify.mjs';

/** @import { CurrentState, Offered } from '#services/restore-types.d.ts' */
/** @import { Fresh } from './backup-file.mjs' */
/** @import { Store } from '#store/types.d.ts' */
/** @import { OfflineNode, RestoreOptions, RestoreResult } from './types.d.ts' */

/**
 * @typedef {object} Current
 * @property {CurrentState | null} known - Its rights and settings, or null where
 * there is no database, or it cannot tell and may be discarded
 * @property {boolean} [damaged] - It is there and could not tell
 * @property {string | null} kept - Where the database as it is now stays
 */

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
 * Notes the restore in the restored database. The copy brought the backup's own
 * writer mark, which a daemon may have seen, so PostgreSQL gets a new one.
 *
 * @param {Store} db - It
 * @param {RestoreOptions} options - Who asked, and of what
 * @param {number} fromBackup - How many credentials of the backup were kept
 * @returns {Promise<void>}
 */
const noteRestore = async (db, options, fromBackup) => {
  const { keepAccess, plain, sha256, dashboard } = options;
  await recordStoreAudit(
    db,
    'store.restore',
    {
      keptAccess: Boolean(keepAccess),
      plain: Boolean(plain),
      // Not named for credentials, or the audit log would take the number out.
      ...(fromBackup && { keptFromBackup: fromBackup }),
      ...(dashboard && { sha256, by: dashboard.personId }),
    },
    dashboard && { actor: dashboard.actor, via: 'web' }
  );

  if (db.driver === 'postgres') {
    await markWriter(db);
  }
};

/**
 * Ends access, and keeps the rights people have now.
 *
 * @param {Store} db - The restored database
 * @param {CurrentState | null} known - What is in use
 * @param {boolean} ownersStay - Whether the owners in use stay whatever the
 * backup holds
 * @returns {Promise<Pick<RestoreResult, 'access' | 'rights'>>} What ended
 */
const takeAccess = async (db, known, ownersStay) => {
  const access = await endAccess(db);

  if (!known) {
    return { access, rights: null };
  }

  // A backup of somebody else must not lock them out, or let its own in.
  if (ownersStay) {
    await keepOwners(db, known.owners);
  }

  const rights = await keepRights(db, known);

  return { access, rights };
};

/**
 * Keeps the settings in use, or asks about the backup's where nothing is.
 *
 * @param {Store} db - The restored database
 * @param {{ known: CurrentState | null, fresh: Fresh, options: RestoreOptions }} restore
 * - What is in use, what a new database has, and who to ask
 * @returns {Promise<string[]>} The settings that stay, where the backup differed
 */
const restoreSettings = async (db, { known, fresh, options }) => {
  if (known?.inUse) {
    const kept = await keepSettings(db, known);

    return kept;
  }

  const names = await settingsToAsk(db, fresh.settings);

  if (names.length > 0) {
    await options.askSettings(names);
  }

  return [];
};

/**
 * Checks and changes the restored database before it counts.
 *
 * @param {OfflineNode} node - The node
 * @param {Store} db - The database, inside the copy's transaction
 * @param {{ known: CurrentState | null, damaged?: boolean, fresh: Fresh, options: RestoreOptions }} restore
 * - What is in use, what a new database has, and what may come back
 * @returns {Promise<Omit<RestoreResult, 'into' | 'kept' | 'copied'>>} What
 * was done
 */
const settle = async (node, db, { known, damaged, fresh, options }) => {
  // Now, as it is applied, and not only when it was asked for.
  const empty =
    !damaged && isEmptyInstallation(known, options.dashboard?.personId);

  if (options.keepCredentials && !empty) {
    throw conflict(
      'this installation is not empty, so the credentials of the backup cannot be kept: that is only for one with no job, no stored credential and nobody else'
    );
  }

  await assertKeys(db);
  const { opened, unreadable } = await verifySealed(
    db,
    node.secrets,
    options.acceptUnreadable
  );
  /** @type {Offered | null} */
  let offered = null;

  // Read before any of it is switched off or removed.
  if (empty) {
    offered = await readOffered(db, unreadable);
  }
  /** @type {Pick<RestoreResult, 'access' | 'rights'>} */
  let ended = { access: null, rights: null };

  if (!options.keepAccess) {
    // In use, the owners stay also where the backup has none of its people.
    ended = await takeAccess(db, known, Boolean(options.dashboard) || !empty);
  }

  const running = await keepRunning(db, known, {
    accept: options.askRunning,
    keepAccess: options.keepAccess,
  });
  // With the access kept too: what ran or was used since is not known.
  const held = await holdWork(db, Date.now());
  await confineUploads(db, webUploadDir(node.paths));
  const settings = await restoreSettings(db, { known, fresh, options });
  // Its `secrets` are there only where somebody was asked.
  /** @type {Omit<Awaited<ReturnType<typeof keepOffered>>, 'secrets'> & { secrets?: string[] }} */
  let chosen = { kept: [], names: [], settings: [] };

  if (offered) {
    chosen = await keepOffered(db, offered, {
      current: known,
      ask: options.askCredentials,
    });
  }

  const bare = running.bare.filter(name => !chosen.names.includes(name));
  const stayed = settings.filter(
    name => !chosen.settings.some(prefix => name.startsWith(prefix))
  );
  // Once the settings are final, as they name secrets too.
  const secrets = await pruneSecrets(db, known?.secrets ?? [], chosen.secrets);
  await noteRestore(db, options, chosen.kept.length);

  return {
    opened,
    unreadable,
    ...ended,
    held,
    settings: stayed,
    running: { ...running, bare, secrets },
    credentials: chosen.kept,
  };
};

/**
 * Copies the backup over a store, and ends what must not come back.
 *
 * @param {OfflineNode} node - The node
 * @param {{ source: Store, target: Store, known: CurrentState | null, damaged?: boolean, replace: boolean, fresh: Fresh, options: RestoreOptions }} restore
 * - The backup, the database and what is known of it
 * @returns {Promise<Omit<RestoreResult, 'into' | 'kept'>>} What was done
 */
const copyBack = async (node, restore) => {
  const { source, target, known, damaged, replace, fresh, options } = restore;

  // Jobs that started since it was asked for.
  if (options.dashboard && known?.running) {
    throw conflict(`${known.running} job(s) are running`);
  }

  /** @type {Awaited<ReturnType<typeof settle>> | undefined} */
  let done;
  /**
   * @param {Store} db - The database, inside the copy's transaction
   * @returns {Promise<void>}
   */
  const finish = async db => {
    done = await settle(node, db, { known, damaged, fresh, options });
  };
  const copied = await copySnapshot(source, target, { replace, finish });

  return { copied, .../** @type {NonNullable<typeof done>} */ (done) };
};

/**
 * Keeps the SQLite database that a restore replaces, encrypted. One that
 * cannot be read is kept as its bytes are, with what SQLite holds beside it.
 *
 * @param {OfflineNode} node - The node
 * @param {string} path - The database
 * @param {Store | null} readable - It, where it can be read
 * @returns {Promise<string>} The backup
 */
const keepFile = async (node, path, readable) => {
  const { home } = node.config;
  const { path: kept } = await newBackup(home, 'before-restore');

  if (readable) {
    await sealStore(node, readable, kept);

    return kept;
  }

  const key = await ensureBackupKey(home, Date.now());
  await sealTo(path, kept, { key });

  for (const suffix of ['-wal', '-journal']) {
    if (pathExistsSync(`${path}${suffix}`)) {
      const beside = await newBackup(home, `before-restore${suffix}`);
      await sealTo(`${path}${suffix}`, beside.path, { key });
    }
  }

  return kept;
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
      damaged: found && !known,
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
      kept = await keepFile(node, path, known ? current : null);
    }

    // What is beside the old database belongs to no new one.
    for (const suffix of ['-wal', '-shm', '-journal']) {
      await rm(`${path}${suffix}`, { force: true });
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
 * Keeps the PostgreSQL database as it is now in an encrypted backup, before
 * the restore replaces it.
 *
 * @param {OfflineNode} node - The node
 * @param {Store} current - The database
 * @param {RestoreOptions} options - Whether it may be lost
 * @returns {Promise<Current>} Its rights, and the backup
 */
const keepCurrent = async (node, current, options) => {
  const { discardCurrent } = options;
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
    const { path } = await newBackup(node.config.home, 'before-restore');
    await sealStore(node, current, path);
    kept = path;
    const known = await readCurrent(current);

    return { known, kept };
  } catch (error) {
    if (hasErrorCode(error, 'E_FORBIDDEN')) {
      throw error;
    }

    if (!discardCurrent) {
      throw cannotRead(error);
    }

    return { known: null, damaged: true, kept };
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
    const { known, damaged, kept } = await keepCurrent(node, target, options);
    // A daemon started meanwhile would lose what it wrote.
    await assertStopped(node.config);
    const result = await copyBack(node, {
      source,
      target,
      known,
      damaged,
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
    const held = await readBackupKey(config.home);
    const source = await openBackup(options.file, {
      folder,
      fresh,
      key: options.key ?? held?.key,
      plain: options.plain,
      sha256: options.sha256,
    });
    const restore = { folder, fresh, options };

    try {
      // The database as it is now is kept with it: a damaged key shows here.
      await ensureBackupKey(config.home, Date.now());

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
