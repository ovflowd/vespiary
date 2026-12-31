import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { access, writeFile } from 'node:fs/promises';
import { connect, createServer } from 'node:net';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { Client } from 'pg';

import { writeCheckedConfig } from '#cli/init/config-file.mjs';
import { loadBootstrapConfig } from '#config/bootstrap.mjs';
import { createLogger } from '#core/logger.mjs';
import { startDaemon } from '#src/daemon.mjs';
import { tempDaemonHome } from '#test/daemon-home.mjs';

import { leftBehind } from '../left-behind.mjs';
import { writeMovedNote } from '../moved.mjs';

/** @import { AddressInfo } from 'node:net' */
/** @import { TestContext } from 'node:test' */

const PG_URL = process.env.VESPIARY_TEST_PG_URL;

/**
 * @param {TestContext} t - The test
 * @returns {Promise<URL>} A new database, dropped after the test
 */
const newDatabase = async t => {
  const name = `vsp_left_${randomBytes(4).toString('hex')}`;
  const admin = new Client({ connectionString: PG_URL });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${name}`);
  t.after(async () => {
    await admin.query(`DROP DATABASE ${name} WITH (FORCE)`);
    await admin.end();
  });
  const url = new URL(String(PG_URL));
  url.pathname = `/${name}`;

  return url;
};

/**
 * A port that answers for the database only once `open` is called.
 *
 * @param {TestContext} t - The test
 * @returns {Promise<{ port: number, open: () => Promise<void> }>} The port
 */
const lateDatabase = async t => {
  const { hostname, port: target } = new URL(String(PG_URL));
  const server = createServer(socket => {
    const upstream = connect(Number(target || 5432), hostname);
    socket.on('error', () => upstream.destroy());
    upstream.on('error', () => socket.destroy());
    socket.pipe(upstream).pipe(socket);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = /** @type {AddressInfo} */ (server.address());
  server.close();
  await once(server, 'close');
  t.after(() => {
    server.close();
  });

  return {
    port,

    /**
     * @returns {Promise<void>}
     */
    async open() {
      server.listen(port, '127.0.0.1');
      await once(server, 'listening');
    },
  };
};

describe('an empty PostgreSQL beside an installation in SQLite', () => {
  it('is nothing to ask a server about without such a file', async t => {
    const home = await tempDaemonHome();
    t.after(() => home[Symbol.asyncDispose]());
    const nowhere = 'postgres://nobody@127.0.0.1:1/none';
    const postgres = {
      driver: /** @type {const} */ ('postgres'),
      url: nowhere,
    };

    const fresh = await leftBehind(postgres, home.path);
    assert.equal(fresh, null);
    await writeFile(join(home.path, 'vespiary.db'), '');
    const empty = await leftBehind(postgres, home.path);
    assert.equal(empty, null);
    await writeFile(join(home.path, 'vespiary.db'), 'data');
    const sqlite = await leftBehind(
      { driver: 'sqlite', url: join(home.path, 'vespiary.db') },
      home.path
    );
    assert.equal(sqlite, null);
  });

  it(
    'is not taken by the daemon or by init, and one with data is',
    { skip: !PG_URL },
    async t => {
      const url = await newDatabase(t);

      const home = await tempDaemonHome();
      t.after(() => home[Symbol.asyncDispose]());
      await writeFile(join(home.path, 'vespiary.db'), 'an installation');
      const env = {
        VESPIARY_HOME: home.path,
        VESPIARY_LISTEN_PORT: '0',
        VESPIARY_SOCKET: home.socket,
        VESPIARY_STORE_URL: url.href,
      };
      const config = await loadBootstrapConfig({ env });
      // One that does start is stopped, so that the failure is all there is.
      const started = async () => {
        const daemon = await startDaemon({
          env,
          config,
          log: createLogger({ level: 'silent' }),
          modules: [],
          handleSignals: false,
        });
        await daemon.stop();
      };
      await assert.rejects(
        started,
        /holds an installation and the PostgreSQL database is empty/
      );

      const configFile = join(home.path, 'config.yaml');
      await assert.rejects(
        writeCheckedConfig(
          configFile,
          { store: { driver: 'postgres', url: url.href } },
          { env: {}, home: home.path }
        ),
        /holds an installation and the PostgreSQL database is empty/
      );
      await assert.rejects(access(configFile), { code: 'ENOENT' });

      const inside = new Client({ connectionString: url.href });
      await inside.connect();
      await inside.query('CREATE TABLE schema_migrations (id int)');
      await inside.end();
      const moved = await leftBehind(
        { driver: 'postgres', url: url.href },
        home.path
      );
      assert.equal(moved, null);
    }
  );

  it(
    'says where a move took the data when another database is named',
    { skip: !PG_URL },
    async t => {
      const url = await newDatabase(t);
      const home = await tempDaemonHome();
      t.after(() => home[Symbol.asyncDispose]());
      await writeMovedNote(join(home.path, 'vespiary.db'), {
        kept: 'vespiary.db.moved-1',
        to: 'the-other-database',
      });

      const refused = await leftBehind(
        { driver: 'postgres', url: url.href },
        home.path
      );

      assert.match(
        String(refused),
        /not the one with your data.*the-other-database/s
      );
    }
  );

  it(
    'waits for a database that starts later, also after a move',
    { skip: !PG_URL },
    async t => {
      const url = await newDatabase(t);
      const late = await lateDatabase(t);
      const home = await tempDaemonHome();
      t.after(() => home[Symbol.asyncDispose]());
      const env = {
        VESPIARY_HOME: home.path,
        VESPIARY_LISTEN_PORT: '0',
        VESPIARY_SOCKET: home.socket,
        VESPIARY_STORE_URL: url.href,
      };
      /**
       * @returns {Promise<void>} Once a daemon started and stopped again
       */
      const started = async () => {
        const daemon = await startDaemon({
          env,
          log: createLogger({ level: 'silent' }),
          modules: [],
          handleSignals: false,
        });
        await daemon.stop();
      };
      await started();
      // What a move to this database leaves behind.
      await writeMovedNote(join(home.path, 'vespiary.db'), {
        kept: 'vespiary.db.moved-1',
        to: 'this database',
      });
      url.hostname = '127.0.0.1';
      url.port = String(late.port);
      env.VESPIARY_STORE_URL = url.href;

      /**
       * @returns {Promise<void>}
       */
      const openLater = async () => {
        await delay(1000);
        await late.open();
      };
      // Heard from at once, so that a start that fails leaves nothing open.
      const [start] = await Promise.allSettled([started(), openLater()]);

      assert.equal(
        start.status,
        'fulfilled',
        String(Reflect.get(start, 'reason'))
      );
    }
  );
});
