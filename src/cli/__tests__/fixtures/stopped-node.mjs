/**
 * A node whose daemon is stopped, and backups made and changed for it.
 */
import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { ensureBackupKey } from '#store/backup-key.mjs';
import { sealTo } from '#store/backup-library.mjs';
import { openStore } from '#store/index.mjs';
import { TEST_KEY } from '#test/services.mjs';

import { cli, socketHome } from './cli.mjs';

/** @import { Store } from '#store/types.d.ts' */
/** @import { CliResult } from './cli.mjs' */

/**
 * @typedef {object} StoppedNode
 * @property {string} home - Its data directory
 * @property {string} database - Its SQLite database
 * @property {Record<string, string>} env - Its environment
 * @property {(args: string[]) => Promise<CliResult>} run - Runs a command
 * @property {() => Promise<void>} [Symbol.asyncDispose] - Removes it
 */

/**
 * Runs statements on a database and closes it.
 *
 * @template T
 * @param {Parameters<typeof openStore>[0]} options - Which one
 * @param {(store: Store) => Promise<T>} work - What to run
 * @returns {Promise<T>} What `work` returned
 */
export const within = async (options, work) => {
  const store = openStore(options);

  try {
    const result = await work(store);

    return result;
  } finally {
    await store.close();
  }
};

/**
 * @param {Store} from - A database with the data the node starts with
 * @param {Record<string, string>} [env] - More environment
 * @returns {Promise<StoppedNode & AsyncDisposable>} The node
 */
export const stoppedNode = async (from, env = {}) => {
  const home = await socketHome();
  const database = join(home.dir, 'vespiary.db');
  await writeFile(
    join(home.dir, 'config.yaml'),
    'listen:\n  host: 127.0.0.1\n  port: 0\n',
    { mode: 0o600 }
  );
  await writeFile(join(home.dir, 'master.key'), TEST_KEY.toString('base64'), {
    mode: 0o600,
  });
  await from.backup(database);
  const vars = { VESPIARY_HOME: home.dir, ...env };

  return {
    home: home.dir,
    database,
    env: vars,
    run: args => cli(args, { env: vars }),
    [Symbol.asyncDispose]: home.cleanup,
  };
};

/**
 * Makes a backup of the node from its database, changed as somebody who holds
 * the key could change it.
 *
 * @param {{ home: string, database: string }} node - The node
 * @param {(store: Store) => Promise<unknown>} change - What is different in it
 * @returns {Promise<string>} The backup
 */
export const backupWith = async ({ home, database }, change) => {
  const plain = join(home, 'changed.db');
  await within({ driver: 'sqlite', path: database }, store =>
    store.backup(plain)
  );
  await within({ driver: 'sqlite', path: plain }, change);
  const key = await ensureBackupKey(home, Date.now());
  const file = join(home, 'changed.vbak');
  await sealTo(plain, file, { key });
  await rm(plain);

  return file;
};
