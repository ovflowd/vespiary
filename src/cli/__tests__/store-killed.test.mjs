/**
 * Kills `store move`, `store undo` and `restore` before each step in turn, and
 * runs them again.
 */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { access, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { promisify } from 'node:util';

import { loadBootstrapConfig } from '#config/bootstrap.mjs';
import { copyToSqliteFile } from '#store/backup-copy.mjs';
import { openStore } from '#store/index.mjs';
import { isMarkedMoved, readMovedNote } from '#store/moved.mjs';
import { fillEveryTable } from '#test/every-table.mjs';
import { createTestServices, TEST_KEY } from '#test/services.mjs';
import { createTestSchema, PG_URL } from '#test/stores.mjs';

import { socketHome } from './fixtures/cli.mjs';

/** @import { TestServices } from '#test/types.d.ts' */

const PG = { skip: !PG_URL && 'VESPIARY_TEST_PG_URL is not set' };
const BIN = new URL('../../../bin/vespiary.mjs', import.meta.url).pathname;
const KILL = new URL('./fixtures/kill-at.mjs', import.meta.url).href;
const run = promisify(execFile);

/** @type {TestServices} */
let filled;
/** @type {number} */
let jobs;

before(async () => {
  filled = await createTestServices();
  await fillEveryTable(filled);
  const row = await filled.store.get('SELECT COUNT(*) AS n FROM jobs');
  jobs = Number(row?.n);
});

after(async () => {
  await filled.cleanup();
});

/**
 * A stopped node with a filled SQLite database, whose commands run as
 * processes of their own.
 *
 * @param {Record<string, string>} [env] - More environment
 * @returns {Promise<any>} The node
 */
const node = async (env = {}) => {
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
const startsOn = async ({ driver, url }) => {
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
const configured = async n => {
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
const everyStep = async attempt => {
  for (let at = 1; at < 60; at += 1) {
    const killed = await attempt(at);

    if (!killed) {
      return at - 1;
    }
  }

  throw new Error('the command has more steps than the test tries');
};

/**
 * @typedef {(n: any) => Promise<{ to: string, env: Record<string, string>,
 * store: any, [Symbol.asyncDispose]: () => Promise<void> }>} Target
 */

/**
 * A move to a target, killed at one step, then run again or undone.
 *
 * @param {Target} target - Makes a new target
 * @param {{ at: number, way: 'again' | 'undo' }} how - The step, and what
 * follows
 * @returns {Promise<boolean>} Whether the command was killed
 */
const killedMove = async (target, { at, way }) => {
  await using other = await target(undefined);
  await using n = await node(other.env);
  const to = other.to || join(n.home, 'other.db');
  const next = other.store || { driver: 'sqlite', url: to };
  const old = { driver: 'sqlite', url: n.database };
  const move = ['store', 'move', to, '--yes'];
  const first = await n.command(move, at);
  const { killed } = first;

  if (!killed) {
    assert.equal(first.code, 0, first.stderr);
  }

  // Never nothing, and never the old one beside a config naming the new.
  const now = await configured(n);
  const found = await startsOn(now);
  assert.ok(found === 'refuses' || found === jobs, `step ${at}: ${found}`);

  if (now.url !== old.url) {
    const left = await startsOn(old);
    assert.equal(left, 'refuses', `step ${at}: two databases start`);
  }

  if (way === 'again' && killed) {
    const again = await n.command(move);
    const done = again.code === 0 || /uses .* already/.test(again.stderr);
    assert.ok(done, `step ${at}, again: ${again.stderr}`);

    const ended = await configured(n);
    const inNew = await startsOn(next);
    const inOld = await startsOn(old);
    assert.equal(ended.driver, next.driver, `step ${at}`);
    assert.deepEqual([inNew, inOld], [jobs, 'refuses'], `step ${at}`);
  } else if (way === 'undo') {
    const undo = await n.command(['store', 'undo']);
    const nothing = /no move to undo/.test(undo.stderr);
    assert.ok(undo.code === 0 || nothing, `step ${at}: ${undo.stderr}`);

    const ended = await configured(n);
    const back = await startsOn(ended);
    assert.equal(ended.url, old.url, `step ${at}`);
    assert.equal(back, jobs, `step ${at}`);
  }

  return killed;
};

/**
 * The move to a target, killed at each step, then run again or undone.
 *
 * @param {Target} target - Makes a new target
 * @returns {Promise<void>}
 */
const killedMoves = async target => {
  const steps = await everyStep(async at => {
    const [killed] = await Promise.all([
      killedMove(target, { at, way: 'again' }),
      killedMove(target, { at, way: 'undo' }),
    ]);

    return Boolean(killed);
  });

  assert.ok(steps > 4, `${steps} steps`);
};

// Each case runs processes of its own on files of its own: side by side.
describe(
  'a command on the database that is killed',
  { concurrency: true },
  () => {
    it('leaves a move that can be run again or undone', async () => {
      await killedMoves(async () => ({
        to: '',
        env: {},
        store: null,
        [Symbol.asyncDispose]: async () => {},
      }));
    });

    it(
      'leaves a move to PostgreSQL that can be run again or undone',
      PG,
      async () => {
        await killedMoves(async () => {
          const schema = await createTestSchema(String(PG_URL));

          return {
            to: 'env:TARGET',
            env: { TARGET: schema.url },
            store: { driver: 'postgres', url: schema.url },
            [Symbol.asyncDispose]: async () => {
              await schema[Symbol.asyncDispose]();
            },
          };
        });
      }
    );

    it('leaves a move from PostgreSQL that can be run again', PG, async () => {
      const steps = await everyStep(async at => {
        await using schema = await createTestSchema(String(PG_URL));
        await using n = await node({ TARGET: schema.url });
        const old = { driver: 'postgres', url: schema.url };
        const next = { driver: 'sqlite', url: n.database };
        const there = await n.command(['store', 'move', 'env:TARGET', '--yes']);
        const move = ['store', 'move', 'sqlite', '--yes'];
        const first = await n.command(move, at);
        const now = await configured(n);
        const found = await startsOn(now);

        assert.equal(there.code, 0, there.stderr);
        assert.ok(
          found === 'refuses' || found === jobs,
          `step ${at}: ${found}`
        );

        if (now.driver === 'sqlite') {
          const left = await startsOn(old);
          assert.equal(left, 'refuses', `step ${at}: two databases start`);
        }

        if (first.killed) {
          const again = await n.command(move);
          const done = again.code === 0 || /uses .* already/.test(again.stderr);
          assert.ok(done, `step ${at}, again: ${again.stderr}`);
        }

        const ended = await configured(n);
        const inNew = await startsOn(next);
        const inOld = await startsOn(old);
        assert.equal(ended.driver, 'sqlite', `step ${at}`);
        assert.deepEqual([inNew, inOld], [jobs, 'refuses'], `step ${at}`);

        return first.killed;
      });

      assert.ok(steps > 3, `${steps} steps`);
    });

    it('leaves an undo that can be run again', async () => {
      const steps = await everyStep(async at => {
        await using n = await node();
        const to = join(n.home, 'other.db');
        const moved = await n.command(['store', 'move', to, '--yes']);
        const first = await n.command(['store', 'undo'], at);
        const now = await configured(n);
        const found = await startsOn(now);

        assert.equal(moved.code, 0, moved.stderr);
        assert.ok(
          found === 'refuses' || found === jobs,
          `step ${at}: ${found}`
        );

        if (first.killed) {
          const again = await n.command(['store', 'undo']);
          const nothing = /no move to undo/.test(again.stderr);
          assert.ok(again.code === 0 || nothing, `step ${at}: ${again.stderr}`);
        }

        const ended = await configured(n);
        const back = await startsOn(ended);
        assert.equal(ended.url, n.database, `step ${at}`);
        assert.equal(back, jobs, `step ${at}`);

        return first.killed;
      });

      assert.ok(steps > 3, `${steps} steps`);
    });

    it('leaves a restore with a database in place', async () => {
      const steps = await everyStep(async at => {
        await using n = await node();
        const file = join(n.home, 'saved.db');
        const store = openStore({ driver: 'sqlite', path: n.database });
        await copyToSqliteFile(store, file);
        await store.run('DELETE FROM board');
        await store.close();

        const first = await n.command(['restore', file, '--yes'], at);
        // A daemon never finds nothing, which it would fill anew.
        const found = await startsOn({ driver: 'sqlite', url: n.database });
        assert.equal(found, jobs, `step ${at}`);

        if (first.killed) {
          const again = await n.command(['restore', file, '--yes']);
          assert.equal(again.code, 0, `step ${at}: ${again.stderr}`);
        }

        const names = await readdir(n.home);
        const left = await readdir(join(n.home, 'run'));
        const bytes = await readFile(n.database);
        assert.ok(bytes.length > 4096);
        assert.ok(!names.some(name => name.endsWith('.restoring')), `${names}`);
        assert.deepEqual(left, [], `step ${at}`);

        return first.killed;
      });

      assert.ok(steps > 3, `${steps} steps`);
    });
  }
);
