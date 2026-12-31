/**
 * Backups of the store, always one SQLite file encrypted with the backup key.
 * The copy is made through the daemon's own connection: no other program may
 * open a live SQLite database (store/sqlite-files.mjs says why), and
 * PostgreSQL needs no programs of its own for this.
 */
import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdtemp, open, readdir, rename, rm, statfs } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';

import { conflict, invalid, notFound } from '#core/errors.mjs';
import {
  ensureBackupKey,
  formatKey,
  keyFor,
  markKeyShown,
  newBackupKey,
  readBackupKey,
} from '#store/backup-key.mjs';
import {
  findBackup,
  listBackups,
  newBackup,
  sealTo,
} from '#store/backup-library.mjs';
import { openSealedFile } from '#store/backup-seal.mjs';
import { fromJson } from '#store/columns.mjs';

import {
  BACKUP_DIR_PREFIX,
  BACKUP_FILE_MODE,
  BACKUP_FILE_NAME,
  DISK_RESERVE_BYTES,
  LAST_BACKUP,
  LAST_RESTORE,
  UPLOAD_DIR_PREFIX,
} from './constants.mjs';
import { setValue } from './kv.mjs';
import { createRestoreRequests } from './restore-asked.mjs';

/** @import { FileHandle } from 'node:fs/promises' */
/** @import { Readable } from 'node:stream' */
/** @import { Paths } from '#core/types.d.ts' */
/** @import { BackupEntry, Store } from '#store/types.d.ts' */
/**
 * @import {
 *   BackupPage,
 *   BackupService,
 *   BackupStatus,
 *   RestoreBy,
 *   RestoreOutcome,
 *   StoreBackup,
 * } from './backup-types.d.ts'
 */

/**
 * @typedef {object} Deps
 * @property {Store} store - The database
 * @property {Paths} paths - The home's paths
 * @property {{ now: () => number }} clock - The clock
 * @property {(folder: string) => Promise<number>} free - Bytes free on a folder's disk
 */

/**
 * @param {string} folder - A folder
 * @returns {Promise<number>} The bytes free on its disk
 */
const freeBytes = async folder => {
  const { bavail, bsize } = await statfs(folder);

  return bavail * bsize;
};

/**
 * @param {number} bytes - A size
 * @returns {number} It in MiB, rounded up
 */
const toMiB = bytes => Math.ceil(bytes / 1024 ** 2);

/**
 * Refuses before writing what would fill the disk that the database is on.
 *
 * @param {Deps} deps - The paths and what is free
 * @param {number} bytes - What is about to be written
 * @param {string} what - What for
 * @returns {Promise<void>}
 */
const assertSpace = async ({ paths, free }, bytes, what) => {
  const found = await free(paths.home);
  const needed = bytes + DISK_RESERVE_BYTES;

  if (found < needed) {
    throw conflict(
      `not enough free disk space ${what}: ${toMiB(needed)} MiB are needed and ${toMiB(found)} MiB are free`
    );
  }
};

/**
 * Removes the plain copies and uploads that a daemon which stopped half way
 * left in `run/`.
 *
 * @param {string} run - The home's `run/` folder
 * @param {string[]} prefixes - How the folders to remove are named
 * @returns {Promise<void>}
 */
export const removeLeftovers = async (run, prefixes) => {
  const names = await readdir(run).catch(() => []);

  for (const name of names) {
    if (prefixes.some(prefix => name.startsWith(prefix))) {
      await rm(join(run, name), { recursive: true, force: true });
    }
  }
};

/**
 * The size and SHA-256 of an open file, read from its start; the handle stays
 * open.
 *
 * @param {FileHandle} handle - The file
 * @returns {Promise<{ size: number, sha256: string }>} What it holds
 */
const digest = async handle => {
  const hash = createHash('sha256');
  let size = 0;

  for await (const chunk of handle.createReadStream({
    start: 0,
    autoClose: false,
  })) {
    hash.update(chunk);
    size += chunk.length;
  }

  return { size, sha256: hash.digest('hex') };
};

/**
 * Copies the store into a folder under `run/`, and encrypts that copy.
 *
 * @param {Deps} deps - The store, the paths and the clock
 * @param {string} dir - The empty folder the plain copy goes in
 * @param {string} dest - Where the backup goes
 * @returns {Promise<void>}
 */
const snapshot = async ({ store, paths, clock }, dir, dest) => {
  const file = join(dir, BACKUP_FILE_NAME);
  {
    // VACUUM INTO takes an empty file as new, writes into it, and keeps its
    // mode.
    await using handle = await open(file, 'wx+', BACKUP_FILE_MODE);
    await handle.sync();
  }
  await store.backup(file);
  const key = await ensureBackupKey(paths.home, clock.now());
  await sealTo(file, dest, { key, at: clock.now() });
  await rm(file);
  // A plain value, which needs no key.
  await setValue(
    /** @type {any} */ ({ store, clock }),
    {
      ...LAST_BACKUP,
      value: clock.now(),
    }
  );
};

/**
 * Runs `work` in an empty folder under `run/` that is removed however it ends.
 *
 * @template T
 * @param {Paths} paths - The home's paths
 * @param {string} prefix - How the folder is named
 * @param {(dir: string) => Promise<T>} work - What to do in it
 * @returns {Promise<T>} What `work` returned
 */
const inFolder = async (paths, prefix, work) => {
  await removeLeftovers(paths.run, [prefix]);
  const dir = await mkdtemp(join(paths.run, prefix));

  try {
    const result = await work(dir);

    return result;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

/**
 * Makes one encrypted copy and returns it open. The file is already deleted
 * from disk: the handle keeps it until the caller closes it, so a copy that
 * is never sent leaves nothing behind.
 *
 * @param {Deps} deps - The store, the paths and the clock
 * @returns {Promise<StoreBackup>} The copy
 */
const openCopy = deps =>
  inFolder(deps.paths, BACKUP_DIR_PREFIX, async dir => {
    const sealed = join(dir, 'backup.vbak');
    await snapshot(deps, dir, sealed);
    await using opened = new AsyncDisposableStack();
    const made = await open(sealed, 'r');
    const handle = opened.use(made);
    const { size, sha256 } = await digest(handle);
    opened.move();

    return { handle, size, sha256 };
  });

/**
 * Makes a backup and keeps it.
 *
 * @param {Deps} deps - The store, the paths and the clock
 * @returns {Promise<BackupEntry>} It
 */
const keep = async deps => {
  const { paths, clock } = deps;
  const { id, path } = await newBackup(paths.home, 'backup', clock.now());
  await inFolder(paths, BACKUP_DIR_PREFIX, dir => snapshot(deps, dir, path));
  const { entry } = await findBackup(paths.home, id);

  return entry;
};

/**
 * @param {Readable} source - A request body
 * @param {string} file - Where it goes
 * @param {number} maxBytes - How long it may be
 * @returns {Promise<void>}
 */
const receiveInto = async (source, file, maxBytes) => {
  let size = 0;

  await pipeline(
    // Left open when it is too long, so the answer still reaches the sender.
    source.iterator({ destroyOnReturn: false }),
    /**
     * @param {AsyncIterable<Buffer>} chunks - The body
     * @yields {Buffer} The same chunks, up to the limit
     * @returns {AsyncGenerator<Buffer>} The chunks
     */
    async function* limited(chunks) {
      for await (const chunk of chunks) {
        size += chunk.length;

        if (size > maxBytes) {
          throw invalid(`a backup may have at most ${maxBytes} bytes`);
        }

        yield chunk;
      }
    },
    createWriteStream(file, {
      flags: 'wx',
      mode: BACKUP_FILE_MODE,
      flush: true,
    })
  );
};

/**
 * Takes a backup from outside into the backups, once all of it verified.
 *
 * @param {Deps} deps - The paths, the clock and what is free
 * @param {Readable} source - The file
 * @param {{ key?: string, maxBytes: number, size?: number }} options - The key
 * where it was made with another one, the size limit and how long the sender
 * says it is
 * @returns {Promise<BackupEntry & { sha256: string }>} It
 */
const receive = async (deps, source, { key, maxBytes, size = maxBytes }) => {
  const { paths, clock } = deps;
  const used = await keyFor(paths.home, key);

  if (!used) {
    throw invalid('send the key that this backup was made with');
  }

  await assertSpace(deps, size, 'for this upload');

  return await inFolder(paths, UPLOAD_DIR_PREFIX, async dir => {
    const file = join(dir, 'upload.vbak');
    await receiveInto(source, file, maxBytes);
    const { sha256 } = await openSealedFile(file, { key: used });
    const { id, path } = await newBackup(paths.home, 'upload', clock.now());
    await rename(file, path);
    const { entry } = await findBackup(paths.home, id);

    return { ...entry, sha256 };
  });
};

/**
 * @param {string} home - The data directory
 * @param {{ limit: number, cursor?: string }} query - The page
 * @returns {Promise<BackupPage>} The backups, newest first
 */
const page = async (home, { limit, cursor }) => {
  const all = await listBackups(home);
  const held = await readBackupKey(home);
  // By time and id, so a backup removed between two pages ends neither.
  const rest = cursor
    ? all.filter(({ at, id }) => {
        const [time = '', last = ''] = cursor.split(':');

        return (
          at < Number(time) ||
          (at === Number(time) && id.localeCompare(last) < 0)
        );
      })
    : all;
  const backups = rest
    .slice(0, limit)
    .map(entry => ({ ...entry, current: entry.keyId === held?.id }));
  const end = backups.at(-1);

  return {
    backups,
    next: rest.length > limit && end ? `${end.at}:${end.id}` : null,
  };
};

/**
 * @param {Deps} deps - The store, the paths and the clock
 * @param {{ namespace: string, key: string }} at - A plain value
 * @returns {Promise<any>} It, or null
 */
const read = async ({ store }, { namespace, key }) => {
  const row = await store.get(
    'SELECT value FROM kv WHERE namespace = ? AND key = ?',
    [namespace, key]
  );

  return fromJson(row?.value, null);
};

/**
 * @param {Deps} deps - The store, the paths and the clock
 * @returns {Promise<Omit<BackupStatus, 'failedAt'>>} The last backup, the key
 * without its bytes and the last restore
 */
const statusOf = async deps => {
  const held = await readBackupKey(deps.paths.home);
  const lastAt = await read(deps, LAST_BACKUP);
  const restore = await read(deps, LAST_RESTORE);
  const key = held && {
    id: held.id,
    createdAt: held.createdAt,
    shownAt: held.shownAt,
  };

  return { lastAt, key, restore };
};

/**
 * @param {Deps} deps - The store, the paths and the clock
 * @returns {Promise<{ id: string, key: string }>} The key, to save
 */
const showKey = async ({ paths, clock }) => {
  const held = await readBackupKey(paths.home);

  if (!held) {
    throw notFound('there is no backup key yet: make a backup first');
  }

  await markKeyShown(paths.home, held, clock.now());

  return { id: held.id, key: formatKey(held.key) };
};

/**
 * @param {Deps} deps - The store, the paths and the clock
 * @returns {Promise<{ id: string }>} The id of the new key
 */
const changeKey = async ({ paths, clock }) => {
  const made = await newBackupKey(paths.home, clock.now());

  return { id: made.id };
};

/**
 * @param {Deps} deps - The store, the paths and the clock
 * @param {string} id - A kept backup
 * @returns {Promise<StoreBackup & { entry: BackupEntry }>} It, open
 */
const openKept = async ({ paths }, id) => {
  const { path, entry } = await findBackup(paths.home, id);
  const handle = await open(path, 'r');
  const { size, sha256 } = await digest(handle);

  return { handle, size, sha256, entry };
};

/**
 * Lets one piece of work of a kind run at a time.
 *
 * @param {string} refusal - What a second one is told
 * @returns {<T>(work: () => Promise<T>) => Promise<T>} Runs the work
 */
const oneAtATime = refusal => {
  let busy = false;

  return async work => {
    if (busy) {
      throw conflict(refusal);
    }

    busy = true;

    try {
      const result = await work();

      return result;
    } finally {
      busy = false;
    }
  };
};

/**
 * Makes, keeps and reads backups. One copy of the store at a time.
 *
 * @param {{ store: Store, paths: Paths, nodeId: string,
 * clock?: { now: () => number }, free?: Deps['free'] }} options - The store,
 * the home's paths, this node, the clock and what tells the free space
 * @returns {BackupService} The service
 */
export const createBackupService = ({
  store,
  paths,
  nodeId,
  clock = Date,
  free = freeBytes,
}) => {
  const deps = { store, paths, clock, free };
  const copying = oneAtATime('a backup is already being made');
  const uploading = oneAtATime('a backup is already being uploaded');
  const restores = createRestoreRequests({
    store,
    paths,
    nodeId,
    reading: oneAtATime('a backup is already being read'),
    /**
     * @param {number} bytes - What is about to be written
     * @param {string} what - What for
     * @returns {Promise<void>}
     */
    assertSpace: (bytes, what) => assertSpace(deps, bytes, what),
  });
  let failedAt = /** @type {number|null} */ (null);

  /**
   * @template T
   * @param {(deps: Deps) => Promise<T>} copy - Makes a copy of the store
   * @returns {Promise<T>} What it returned
   */
  const alone = copy =>
    copying(async () => {
      try {
        const made = await copy(deps);
        failedAt = null;

        return made;
      } catch (error) {
        failedAt = clock.now();
        throw error;
      }
    });

  return {
    /**
     * Last failed copy in this daemon, until the next successful backup.
     * @returns {number|null} Failure time
     */
    get failedAt() {
      return failedAt;
    },
    /**
     * When the last backup was made, by any daemon on this store.
     *
     * @returns {Promise<number | null>} The time, or null when none was
     */
    lastAt: () => read(deps, LAST_BACKUP),
    /**
     * A copy that is not kept: the file is deleted from disk, and the handle
     * holds it until the caller closes it.
     *
     * @returns {Promise<StoreBackup>} The copy
     */
    create: () => alone(openCopy),
    /**
     * A backup that is kept.
     *
     * @returns {Promise<BackupEntry>} It
     */
    add: () => alone(keep),
    /**
     * @returns {Promise<BackupStatus>} The last backup, key and restore
     */
    async status() {
      const held = await statusOf(deps);

      return { ...held, failedAt };
    },
    /**
     * @param {{ limit: number, cursor?: string }} query - The page
     * @returns {Promise<BackupPage>} The kept backups, newest first
     */
    list: query => page(paths.home, query),
    /**
     * @param {string} id - A kept backup
     * @returns {Promise<StoreBackup & { entry: BackupEntry }>} It, open
     */
    read: id => openKept(deps, id),
    /**
     * @param {Readable} source - A file from outside
     * @param {{ key?: string, maxBytes: number, sessionKey?: string }} options
     * - Its key, the limit and the session of the dashboard that sends it
     * @returns {Promise<BackupEntry & { sha256: string }>} It, verified
     */
    upload: (source, { sessionKey, ...options }) =>
      uploading(async () => {
        const made = await receive(deps, source, options);

        restores.uploaded(made, sessionKey);

        return made;
      }),
    offerCredentials: restores.offerCredentials,
    /**
     * @returns {Promise<{ id: string, key: string }>} The key, to save
     */
    showKey: () => showKey(deps),
    /**
     * @returns {Promise<{ id: string }>} The id of the new key
     */
    changeKey: () => changeKey(deps),
    /**
     * @param {RestoreOutcome} outcome - How a restore ended
     * @returns {Promise<void>}
     */
    async noteRestore(outcome) {
      await setValue(/** @type {any} */ (deps), {
        ...LAST_RESTORE,
        value: outcome,
      });
    },
    requestRestore: restores.requestRestore,
  };
};
