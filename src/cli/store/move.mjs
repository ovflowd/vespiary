/**
 * `vespiary store move`: copies the database of a stopped node into an empty
 * one, marks the old one so that nothing starts on it again, and switches
 * config.yaml. Stopped at any point, one of the two is in use or neither
 * starts, and running it again or `store undo` ends it.
 */
import { open, realpath, rm, stat } from 'node:fs/promises';

import { writeFileAtomic } from '#core/atomic-write.mjs';
import { conflict, invalid } from '#core/errors.mjs';
import { pathExistsSync } from '#core/file-entry.mjs';
import {
  databaseIdentity,
  liveNodes,
  otherMembers,
  readUse,
  recordStoreAudit,
  runningJobs,
} from '#services/store-move.mjs';
import { newBackup } from '#store/backup-library.mjs';
import { SNAPSHOT } from '#store/constants.mjs';
import { copyStore } from '#store/copy.mjs';
import { openStore } from '#store/index.mjs';
import {
  isMarkedMoved,
  markMoved,
  readMovedNote,
  unmarkMoved,
  writeMovedNote,
} from '#store/moved.mjs';
import { sqliteFiles } from '#store/sqlite-files.mjs';

import { planStore, writeStore } from './config-file.mjs';
import { putInPlace, removeDatabase, sealStore, unsealTo } from './files.mjs';
import { openExisting } from './offline.mjs';
import { readRecord, writeRecord } from './record.mjs';
import { parseStore, sameStore, storeName } from './target.mjs';
import { interrupted, undoMove } from './undo.mjs';
import { verifySealed } from './verify.mjs';

/** @import { StoreUse } from '#services/restore-types.d.ts' */
/** @import { Store } from '#store/types.d.ts' */
/** @import { MoveOptions, MoveResult, OfflineNode, StoreSpec } from './types.d.ts' */

/**
 * @typedef {object} Target
 * @property {Store} store - The new database
 * @property {boolean} replace - Whether it holds what a move left behind
 * @property {() => Promise<void>} commit - Puts it where it belongs
 * @property {() => Promise<void>} discard - Takes it out of use again, after a
 * commit
 * @property {() => Promise<void>} close - Closes it, and removes what a failed
 * or rehearsed copy made
 */

/**
 * Makes sure a file is on the disk.
 *
 * @param {string} path - The file
 * @returns {Promise<void>}
 */
const sync = async path => {
  await using handle = await open(path, 'r');

  await handle.sync();
};

/**
 * A new SQLite database, built beside its place and renamed into it once
 * complete.
 *
 * @param {string} path - Where it goes
 * @returns {Promise<Target>} The target
 */
const sqliteTarget = async path => {
  const note = readMovedNote(path);

  if (!note && sqliteFiles(path).some(file => pathExistsSync(file))) {
    throw conflict(
      `${path} exists already: move it away, or name another path`
    );
  }

  const building = `${path}.moving`;
  await removeDatabase(building);
  const store = openStore({ driver: 'sqlite', path: building });
  let placed = false;

  /**
   * Renames the finished database into its place.
   *
   * @returns {Promise<void>}
   */
  const commit = async () => {
    await store.close();
    await sync(building);
    await putInPlace(building, path);
    placed = true;
  };

  /**
   * Removes it from its place again. A database that moved away from this path
   * leaves its note there once more.
   *
   * @returns {Promise<void>}
   */
  const discard = async () => {
    if (note) {
      await writeFileAtomic(path, note, { mode: 0o600 });

      return;
    }

    await removeDatabase(path);
  };

  /**
   * Closes it, and removes a file that was never put in its place.
   *
   * @returns {Promise<void>}
   */
  const close = async () => {
    await store.close();

    if (!placed) {
      await removeDatabase(building);
    }
  };

  return { store, replace: false, commit, discard, close };
};

/**
 * A copy into PostgreSQL is in place once its transaction commits.
 *
 * @returns {Promise<void>}
 */
const committed = async () => {};

/**
 * A PostgreSQL database that exists.
 *
 * @param {string} url - Its URL
 * @param {boolean} replaceOld - Whether to empty one that was moved away from
 * @returns {Promise<Target>} The target
 */
const postgresTarget = async (url, replaceOld) => {
  const store = openStore({ driver: 'postgres', url });
  let marked;

  try {
    // This also connects before the source's transaction opens.
    marked = await isMarkedMoved(store);

    if (marked && !replaceOld) {
      throw conflict(
        'Vespiary moved away from this database before, and it still holds the data of that time. --replace-old throws that away.'
      );
    }
  } catch (error) {
    await store.close();

    throw error;
  }

  /**
   * Marks it, so that the next try may empty it.
   *
   * @returns {Promise<void>}
   */
  const discard = () => store.tx(markMoved);

  /**
   * Closes its connections.
   *
   * @returns {Promise<void>}
   */
  const close = () => store.close();

  return { store, replace: marked, commit: committed, discard, close };
};

/**
 * Refuses a database that jobs or other nodes still use.
 *
 * @param {Store} source - The database, inside its transaction
 * @param {{ nodeId: string, to: StoreSpec, options: MoveOptions }} move - The
 * move
 * @returns {Promise<string[]>} The other nodes that keep their data here
 */
const assertUnused = async (source, { nodeId, to, options }) => {
  const running = await runningJobs(source);

  if (running > 0) {
    throw conflict(
      `${running} job(s) are running. Start Vespiary, drain the node (vespiary nodes drain <id>), wait for them to end, stop it, and run this again. After the move, vespiary nodes undrain <id>.`
    );
  }

  if (source.driver === 'postgres') {
    const live = await liveNodes(source, nodeId);

    if (live.length > 0) {
      throw conflict(
        `${live.join(', ')} still uses this database: stop Vespiary there, wait half a minute, and run this again`
      );
    }
  }

  const members = await otherMembers(source, nodeId);

  if (members.length === 0) {
    return members;
  }

  if (to.driver === 'sqlite') {
    throw conflict(
      `other nodes keep their data in this database (${members.join(', ')}), which SQLite cannot share: remove them first`
    );
  }

  if (!options.membersStopped) {
    throw conflict(
      `other nodes keep their data in this database (${members.join(', ')}): stop Vespiary on each, then add --members-stopped, and set the new database on each`
    );
  }

  return members;
};

/**
 * @typedef {object} Move
 * @property {Store} source - The database in use
 * @property {Target} target - The new one
 * @property {StoreSpec} to - Where the new one is
 * @property {string | null} path - The old SQLite database
 * @property {string | null} kept - The encrypted backup it is kept in
 * @property {MoveOptions} options - What may be lost
 * @property {boolean} committed - Whether the new one is in its place
 * @property {boolean} marked - Whether the old one is marked
 */

/**
 * Copies, inside one transaction of the source, which holds off a daemon that
 * starts meanwhile: the SQLite file is locked, and on PostgreSQL the list of
 * migrations, which a starting daemon reads first. The new database is then in
 * its place, and on PostgreSQL the old one is marked as the transaction
 * commits.
 *
 * @param {OfflineNode} node - The node
 * @param {Move} move - The move
 * @returns {Promise<Omit<MoveResult, 'from' | 'to' | 'kept' | 'keptBytes' | 'checked' | 'config'>>}
 * What was copied
 */
const copyInto = async (node, move) => {
  const { source, target, to, path, kept, options } = move;
  const { nodeId, secrets, config, env } = node;

  if (source.driver === 'postgres') {
    await source.exec('LOCK TABLE schema_migrations IN ACCESS EXCLUSIVE MODE');
  }

  let opened = 0;
  /** @type {string[]} */
  let unreadable = [];
  const members = await assertUnused(source, { nodeId, to, options });
  const change = await planStore(config, env);

  /**
   * Checks the copy before it counts, notes the move in it, and records how to
   * undo it before anything of it is in use.
   *
   * @param {Store} db - The new database, inside the copy's transaction
   * @returns {Promise<void>}
   */
  const finish = async db => {
    const found = await verifySealed(db, secrets, options.acceptUnreadable);
    ({ opened, unreadable } = found);
    await recordStoreAudit(db, 'store.move', {
      from: config.store.driver,
      to: to.driver,
    });

    if (options.check) {
      return;
    }

    const use = await readUse(db);
    let inode = null;

    if (path !== null) {
      const { dev, ino } = await stat(path);
      inode = { dev, ino };
    }

    await writeRecord(config.home, {
      at: Date.now(),
      from: config.store.driver,
      to: { driver: to.driver, written: to.written },
      kept,
      path,
      inode,
      config: change,
      use,
    });
  };
  const copied = await copyStore(source, target.store, {
    replace: target.replace,
    rehearse: options.check,
    finish,
  });

  if (!options.check) {
    await target.commit();
    move.committed = true;

    if (source.driver === 'postgres') {
      await markMoved(source);
    }
  }

  return { copied, opened, unreadable, members };
};

/**
 * Drops the old file's inode from the record once the file is gone: a file
 * system may give it to the next file, and another database at that path would
 * then pass for the old one.
 *
 * @param {string} home - The daemon home
 * @returns {Promise<void>}
 */
const forgetInode = async home => {
  const record = await readRecord(home);

  if (record) {
    await writeRecord(home, { ...record, inode: null });
  }
};

/**
 * Keeps a moved SQLite database in an encrypted backup, and leaves a note in
 * its place, while this command still holds its lock.
 *
 * @param {OfflineNode} node - The node
 * @param {Move} move - The move
 * @returns {Promise<number>} The size of the backup
 */
const setAside = async (node, { source, to, path, kept }) => {
  const file = String(path);
  const name = String(kept);
  // One file, with nothing beside it that could be applied to the note.
  const row = await source.get('PRAGMA journal_mode = DELETE');

  if (row?.journal_mode !== 'delete') {
    throw conflict(`${file} is in use: stop every program that has it open`);
  }

  try {
    await sealStore(node, source, name);
    await writeMovedNote(file, { kept: name, to: storeName(to) });
    await forgetInode(node.config.home);
  } catch (error) {
    await rm(name, { force: true });

    throw error;
  }

  const info = await stat(name);

  return info.size;
};

/**
 * Takes a move back that failed after the new database was in place.
 *
 * @param {OfflineNode} node - The node
 * @param {Move} move - The move
 * @returns {Promise<void>}
 */
const takeBack = async (node, move) => {
  const { source, target, path, kept } = move;

  if (move.marked && kept) {
    const plain = `${path}.undoing`;
    await unsealTo(node, kept, plain);
    await putInPlace(plain, String(path));
    await rm(kept);
  } else if (move.marked) {
    await source.tx(unmarkMoved);
  }

  if (move.committed) {
    await target.discard();
  }
};

/**
 * Copies, marks the old database and only then names the new one in
 * config.yaml: a daemon that starts in between finds the mark and refuses.
 *
 * @param {OfflineNode} node - The node
 * @param {Move} move - The move
 * @returns {Promise<Omit<MoveResult, 'from' | 'to' | 'kept' | 'checked'>>}
 * What was done
 */
const copyAndSwitch = async (node, move) => {
  const { source, target, to, options } = move;

  try {
    await assertOtherDatabase(source, target.store);
    const result = await source.tx(() => copyInto(node, move), SNAPSHOT);

    if (options.check) {
      return { ...result, keptBytes: null, config: null };
    }

    let keptBytes = null;

    if (move.kept) {
      keptBytes = await setAside(node, move);
    }

    move.marked = true;
    const { written, reason } = await writeStore(node.config, to, node.env);

    return { ...result, keptBytes, config: { written, reason } };
  } catch (error) {
    await takeBack(node, move);

    throw error;
  }
};

/**
 * The new database of a move.
 *
 * @param {StoreSpec} to - Where it is
 * @param {MoveOptions} options - Whether a moved one may be emptied
 * @returns {Promise<Target>} The target
 */
const openTarget = async ({ driver, url }, { replaceOld }) => {
  const make = driver === 'sqlite' ? sqliteTarget : postgresTarget;
  const target = await make(String(url), Boolean(replaceOld));

  return target;
};

/**
 * Refuses the database in use under another spelling: the copy would wait for
 * itself.
 *
 * @param {Store} source - The database in use
 * @param {Store} target - The new one
 * @returns {Promise<void>}
 */
const assertOtherDatabase = async (source, target) => {
  if (source.driver !== 'postgres' || target.driver !== 'postgres') {
    return;
  }

  const used = await databaseIdentity(source);
  const named = await databaseIdentity(target);

  if (used === named) {
    throw invalid('that is the database Vespiary uses already');
  }
};

/**
 * Moves the database of a stopped node, or checks that it could.
 *
 * @param {OfflineNode} node - The node
 * @param {MoveOptions} options - Where to, and what may be lost
 * @returns {Promise<MoveResult>} What happened
 */
export const moveStore = async (node, options) => {
  const { config, env } = node;
  const to = await parseStore(options.to, {
    home: config.home,
    cwd: options.cwd,
    env,
  });

  if (sameStore(config.store, to)) {
    throw invalid(`Vespiary uses ${storeName(to)} already`);
  }

  if (config.cluster.mode === 'member' && to.driver !== 'postgres') {
    throw invalid('a member of a cluster needs PostgreSQL');
  }

  let { replaceOld } = options;
  const record = await readRecord(config.home);
  let cutShort = false;
  if (record) {
    cutShort = await interrupted(node, record, to);
  }

  // What an earlier try left goes first, and may be emptied: nothing ran on it.
  if (cutShort && !options.check) {
    const { emptiable } = await undoMove(node);
    replaceOld ||= emptiable;
  }

  const source = await openExisting(config.store);
  const checked = Boolean(options.check);
  let path = null;
  let kept = null;
  let done;

  try {
    // A SQLite database keeps its old rows in an encrypted backup.
    if (source.driver === 'sqlite') {
      path = await realpath(String(config.store.url));
      const made = await newBackup(config.home, 'before-move');
      kept = made.path;
    }

    const target = await openTarget(to, { ...options, replaceOld });

    try {
      done = await copyAndSwitch(node, {
        source,
        target,
        to,
        path,
        kept,
        options,
        committed: false,
        marked: false,
      });
    } finally {
      await target.close();
    }
  } finally {
    await source.close();
  }

  return {
    ...done,
    checked,
    from: storeName(config.store),
    to: storeName(to),
    kept: checked ? null : kept,
  };
};
