/**
 * A stopped node whose commands can be killed before each of their steps.
 */
import { execFile } from 'node:child_process';
import { access, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before } from 'node:test';
import { promisify } from 'node:util';

import { loadBootstrapConfig } from '#config/bootstrap.mjs';
import { openStore } from '#store/index.mjs';
import { isMarkedMoved, readMovedNote } from '#store/moved.mjs';
import { fillEveryTable } from '#test/every-table.mjs';
import { createTestServices, TEST_KEY } from '#test/services.mjs';

import { socketHome } from './cli.mjs';

/** @import { TestServices } from '#test/types.d.ts' */

const BIN = new URL('../../../../bin/vespiary.mjs', import.meta.url).pathname;
const KILL = new URL('./kill-at.mjs', import.meta.url).href;
const run = promisify(execFile);

/** @type {TestServices} */
let filled;
/** @type {number} */
let jobs;

/**
 * Fills the database that every node starts with, for the tests of a file.
 *
 * @returns {void}
 */
export const useFilledStore = () => {
  before(async () => {
    filled = await createTestServices();
    await fillEveryTable(filled);
    const row = await filled.store.get('SELECT COUNT(*) AS n FROM jobs');
    jobs = Number(row?.n);
  });

  after(async () => {
    await filled.cleanup();
  });
};

/** @returns {number} The jobs that the database holds */
export const jobCount = () => jobs;

/**
 * A stopped node with a filled SQLite database, whose commands run as
 * processes of their own.
 *
 * @param {Record<string, string>} [env] - More environment
 * @returns {Promise<any>} The node
 */
export const node = async (env = {}) => {
  const home = await socketHome();
  const database = join(home.dir, 'vespiary.db');
  await writeFile(join(home.dir, 'config.yaml'), 'listen:\n  port: 0\n', {
    mode: 0o600,
  });
  await writeFile(join(home.dir, 'master.key'), TEST_KEY.toString('base64'), {
    mode: 0o600,
  });
  await filled.store.backup(database);
  const vars = { PATH: process.env.PATH, VESPIARY_HOME: home.dir, ...env };

  /**
   * @param {string[]} args - The command
   * @param {number} [killAt] - The step to die before
   * @returns {Promise<{ code: number, killed: boolean, stderr: string }>}
   */
  const command = async (args, killAt = 0) => {
    try {
      const { stderr } = await run(
        process.execPath,
        ['--import', KILL, BIN, ...args],
        { env: { ...vars, KILL_AT: String(killAt) } }
      );

      return { code: 0, killed: false, stderr };
    } catch (error) {
      const { code, signal, stderr } = /** @type {any} */ (error);

      return { code, killed: signal === 'SIGKILL', stderr };
    }
  };

  return {
    home: home.dir,
    database,
    vars,
    command,
    [Symbol.asyncDispose]: home.cleanup,
  };
};

/**
 * What a daemon that starts now would find.
 *
 * @param {any} store - A `store` section of the config
 * @returns {Promise<number | 'refuses'>} The jobs, or that it refuses to start
 */
export const startsOn = async ({ driver, url }) => {
  if (driver === 'sqlite') {
    // Without a file a daemon makes an empty database.
    await access(url);

    if (readMovedNote(url)) {
      return 'refuses';
    }
  }

  const store = openStore(
    driver === 'sqlite' ? { driver, path: url } : { driver, url }
  );

  try {
    if (driver === 'postgres') {
      const marked = await isMarkedMoved(store);

      if (marked) {
        return 'refuses';
      }
    }

    const row = await store.get('SELECT COUNT(*) AS n FROM jobs');

    return Number(row?.n);
  } finally {
    await store.close();
  }
};

/**
 * @param {any} n - The node
 * @returns {Promise<any>} The store its config names
 */
export const configured = async n => {
  const { store } = await loadBootstrapConfig({ env: n.vars });

  return store;
};

/**
 * Kills a command before each of its steps, and checks what is left.
 *
 * @param {(killAt: number) => Promise<boolean>} attempt - Runs once; true
 * while the command was killed
 * @returns {Promise<number>} How many steps it has
 */
export const everyStep = async attempt => {
  for (let at = 1; at < 60; at += 1) {
    const killed = await attempt(at);

    if (!killed) {
      return at - 1;
    }
  }

  throw new Error('the command has more steps than the test tries');
};
