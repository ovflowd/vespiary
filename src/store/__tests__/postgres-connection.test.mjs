import assert from 'node:assert/strict';
import { AsyncResource } from 'node:async_hooks';
import { rm, writeFile } from 'node:fs/promises';
import { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { describe, it } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { inspect } from 'node:util';

import { createLogger } from '#core/logger.mjs';
import { openPgProxy } from '#test/pg-proxy.mjs';
import { createTestSchema, PG_URL } from '#test/stores.mjs';
import { waitUntil } from '#test/wait.mjs';

import * as constants from '../constants.mjs';
import { CommitUnknown, StoreAway, storeReason } from '../errors.mjs';
import { migrate } from '../migrate.mjs';
import { openPostgresStore } from '../postgres.mjs';

const { PG_MIGRATION_LOCK, UNLIMITED } = constants;

/** @import { PgProxy } from '#test/types.d.ts' */
/** @import { PostgresLimits, Queryable, Store } from '../types.d.ts' */

/** Runs something as if no transaction was open around it. */
const elsewhere = new AsyncResource('elsewhere');

/** Long enough to tell a limit of a test from the store's own. */
const SOON_MS = 5000;

/**
 * An empty schema, a proxy before it and a store that goes through it.
 *
 * @param {{ limits?: PostgresLimits, max?: number, params?: Record<string, string> }} [options]
 * - The store's limits and pool size, and what to add to its URL
 * @returns {Promise<{ store: Store, other: Store, proxy: PgProxy, lines: string[] } & AsyncDisposable>}
 * The store, one past the proxy, the proxy, and what the store logged
 */
const openCase = async ({ params = {}, ...options } = {}) => {
  await using resources = new AsyncDisposableStack();
  const schema = await createTestSchema(String(PG_URL));
  resources.use(schema);
  const other = openPostgresStore({ url: schema.url });
  resources.defer(() => other.close());
  const proxy = await openPgProxy(schema.url);
  resources.use(proxy);
  /** @type {string[]} */
  const lines = [];
  const destination = new Writable({
    write(chunk, _encoding, done) {
      lines.push(String(chunk));
      done();
    },
  });
  const log = createLogger({ destination });
  const url = new URL(proxy.url);
  for (const [name, value] of Object.entries(params)) {
    url.searchParams.set(name, value);
  }
  const store = openPostgresStore({ url: url.href, log, ...options });
  resources.defer(async () => {
    void store.hurry(1);
    await store.close();
  });
  await other.exec(
    'CREATE TABLE t (id INT PRIMARY KEY, v TEXT NOT NULL, data JSONB); ' +
      "INSERT INTO t VALUES (1, 'one', NULL), (2, 'two', NULL)"
  );
  const owned = resources.move();

  return {
    store,
    other,
    proxy,
    lines,
    [Symbol.asyncDispose]: () => owned.disposeAsync(),
  };
};

/**
 * Ends the server's side of a connection, as an administrator or a restart
 * does.
 *
 * @param {Store} other - A store with connections of its own
 * @param {Queryable} db - What runs on the connection
 * @returns {Promise<() => Promise<void>>} Ends it
 */
const terminator = async (other, db) => {
  const row = await db.get('SELECT pg_backend_pid() AS pid');

  return async () => {
    await other.get('SELECT pg_terminate_backend(?)', [row?.pid]);
  };
};

/**
 * How long a call takes to fail.
 *
 * @param {() => Promise<unknown>} call - The call
 * @returns {Promise<{ ms: number, error: any }>} The time and what it threw
 */
const failure = async call => {
  const started = performance.now();

  try {
    await call();
  } catch (error) {
    return { ms: performance.now() - started, error };
  }

  return assert.fail('it did not fail');
};

/**
 * A statement that is still running when its connection ends.
 *
 * @param {Queryable} db - Where to run it
 * @returns {Promise<unknown>} Its answer
 */
const long = db => db.get('SELECT pg_sleep(20)');

describe('postgres connections', { skip: !PG_URL }, () => {
  describe('a connection that is lost', () => {
    it('fails its transaction while nothing is asked, and only that', async () => {
      await using t = await openCase();

      await assert.rejects(
        t.store.tx(async db => {
          const terminate = await terminator(t.other, db);
          await db.run("UPDATE t SET v = 'lost' WHERE id = 1");
          await terminate();
          await waitUntil(() => t.lines.some(line => line.includes('57P01')), {
            what: 'the loss to be logged',
          });
          await db.run("UPDATE t SET v = 'lost' WHERE id = 2");
        })
      );

      const rows = await t.store.all('SELECT v FROM t ORDER BY id');
      assert.deepEqual(rows, [{ v: 'one' }, { v: 'two' }]);
    });

    it('fails the statement that runs, in a transaction and outside of one', async () => {
      await using t = await openCase();
      const inside = t.store.tx(long);
      const outside = long(t.store);
      const both = Promise.allSettled([inside, outside]);
      await waitUntil(
        async () => {
          const row = await t.other.get(
            "SELECT count(*) AS n FROM pg_stat_activity WHERE query = 'SELECT pg_sleep(20)' AND application_name = 'vespiary' AND state = 'active'"
          );
          return Number(row?.n) >= 2;
        },
        { what: 'both statements to run' }
      );

      t.proxy.cut();

      const results = await both;
      assert.deepEqual(
        results.map(result => result.status),
        ['rejected', 'rejected']
      );
      const row = await t.store.get('SELECT v FROM t WHERE id = 1');
      assert.equal(row?.v, 'one');
    });

    it('is replaced when nobody used it', async () => {
      await using t = await openCase();
      await t.store.get('SELECT 1');

      t.proxy.cut();
      await waitUntil(() => t.lines.length > 0, { what: 'the loss' });

      const row = await t.store.get('SELECT v FROM t WHERE id = 1');
      assert.equal(row?.v, 'one');
      assert.match(t.lines[0] ?? '', /lost a postgres connection/);
    });

    it('says so when nobody knows whether its transaction was saved', async () => {
      await using t = await openCase();
      t.proxy.breakAt('COMMIT', 'cut');

      await assert.rejects(
        t.store.tx(db => db.run("UPDATE t SET v = 'x' WHERE id = 1")),
        CommitUnknown
      );
      const row = await t.store.get('SELECT v FROM t WHERE id = 1');
      assert.equal(row?.v, 'x');
    });
  });

  it('says so too of a single statement that changes something', async () => {
    await using t = await openCase({ max: 1 });
    t.proxy.breakAt("SET v = 'x'", 'cut');
    await assert.rejects(
      t.store.run("UPDATE t SET v = 'x' WHERE id = 1"),
      CommitUnknown
    );
    const row = await t.store.get('SELECT v FROM t WHERE id = 1');
    assert.equal(row?.v, 'x');

    t.proxy.breakAt('SELECT v', 'cut');
    const { error } = await failure(() => t.store.get('SELECT v FROM t'));
    assert.ok(error instanceof StoreAway && !(error instanceof CommitUnknown));

    // An answer of the server, so nothing was saved.
    await t.store.exec('SET default_transaction_read_only = on');
    const refused = await failure(() => t.store.run("UPDATE t SET v = 'y'"));
    assert.ok(refused.error instanceof StoreAway);
    assert.ok(!(refused.error instanceof CommitUnknown));
  });

  it('is away, once it has answered, whatever refuses a new connection', async () => {
    const refusal = {
      code: '28P01',
      message: 'password authentication failed',
    };
    await using t = await openCase();
    t.proxy.fail(refusal);
    const before = await failure(() => t.store.get('SELECT 1'));
    assert.equal(before.error.code, '28P01');

    t.proxy.restore();
    await t.store.get('SELECT 1');
    t.proxy.fail(refusal);
    // The first loss can still be under way.
    await waitUntil(() => t.lines.length > 0, { what: 'the loss' });
    const after = await failure(() => t.store.get('SELECT 1'));
    assert.ok(after.error instanceof StoreAway);
    assert.match(storeReason(after.error), /password/);
  });

  it('fails who waits for a connection while a certificate file is gone', async () => {
    const certificate = join(tmpdir(), `connection-${process.pid}.pem`);
    await writeFile(certificate, '');
    await using t = await openCase({
      max: 1,
      limits: { connectMs: 200 },
      params: { sslmode: 'disable', sslrootcert: certificate },
    });

    try {
      t.proxy.silence();
      const waiting = Array.from({ length: 3 }, () =>
        failure(() => t.store.get('SELECT 1'))
      );
      await rm(certificate);
      const failures = await Promise.all(waiting);
      assert.match(storeReason(failures[2].error), /ENOENT/);

      await writeFile(certificate, '');
      t.proxy.restore();
      const row = await t.store.get('SELECT v FROM t WHERE id = 1');
      assert.equal(row?.v, 'one');
    } finally {
      await rm(certificate, { force: true });
    }
  });

  it('refuses a TLS setting that the driver takes for another', async () => {
    await using t = await openCase({ params: { ssl: 'false' } });

    const { error } = await failure(() => t.store.get('SELECT 1'));

    assert.match(error.message, /sslmode/);
  });

  it('tells a transaction that was rolled back from a saved one', async () => {
    await using t = await openCase({ limits: { statementMs: 200 } });

    await assert.rejects(
      t.store.tx(async db => {
        await db.run("UPDATE t SET v = 'x' WHERE id = 1");
        await db.get('SELECT pg_sleep(5)').catch(() => {});
      }),
      /was rolled back/
    );
    const row = await t.store.get('SELECT v FROM t WHERE id = 1');
    assert.equal(row?.v, 'one');
  });

  it('leaves no connection open after a sign-in that failed', async context => {
    const connect = context.mock.method(Socket.prototype, 'connect');
    const url = new URL(String(PG_URL));
    url.password = '';
    const store = openPostgresStore({ url: url.href });

    await failure(() => store.get('SELECT 1'));
    await store.close();

    const sockets = connect.mock.calls.map(
      call => /** @type {Socket | undefined} */ (call.this)
    );
    assert.deepEqual(
      sockets.map(socket => socket?.destroyed),
      [true]
    );
  });

  it('waits only for a database that may answer without a change here', async () => {
    const base = new URL(String(PG_URL));
    /**
     * What a store with another URL fails with.
     *
     * @param {(url: URL) => void} change - The mistake
     * @returns {Promise<any>} The error
     */
    const failsWith = async change => {
      const url = new URL(base);
      change(url);
      const store = openPostgresStore({ url: url.href });
      const { error } = await failure(() => store.get('SELECT 1'));
      await store.close();
      return error;
    };

    const nobody = await failsWith(url => {
      url.host = 'localhost:1';
    });
    assert.ok(nobody instanceof StoreAway);
    assert.match(storeReason(nobody), /ECONNREFUSED/);
    assert.doesNotMatch(JSON.stringify(nobody), /ECONNREFUSED|localhost/);
    const noSocket = await failsWith(url => {
      url.searchParams.set('host', '/nonexistent');
    });
    assert.ok(noSocket instanceof StoreAway, noSocket);

    /** @type {((url: URL) => void)[]} */
    const mistakes = [
      url => url.searchParams.set('sslrootcert', '/nonexistent/ca.pem'),
      // This server has no TLS.
      url => url.searchParams.set('sslmode', 'verify-full'),
      url => {
        url.password = '';
      },
      url => {
        url.pathname = '/no_such_database';
      },
    ];
    for (const mistake of mistakes) {
      const error = await failsWith(mistake);
      assert.ok(!(error instanceof StoreAway), `${mistake}: ${error.cause}`);
    }
  });

  describe('time limits', () => {
    it('hold beside the search path of the URL, unknown to a pooler at the start', async () => {
      await using t = await openCase();
      const row = await t.store.get(
        `SELECT current_setting('statement_timeout') AS statement,
                current_setting('lock_timeout') AS lock,
                current_setting('idle_in_transaction_session_timeout') AS idle,
                current_setting('search_path') AS path`
      );

      assert.match(row?.path, /^vsp_test_/);
      assert.deepEqual(
        { statement: row?.statement, lock: row?.lock, idle: row?.idle },
        { statement: '1min', lock: '35s', idle: '15s' }
      );
      const keepalive = await t.store.get(
        `SELECT current_setting('tcp_keepalives_idle') AS idle,
                current_setting('tcp_keepalives_interval') AS pause,
                current_setting('tcp_keepalives_count') AS count`
      );
      assert.deepEqual(keepalive, { idle: '10', pause: '10', count: '3' });
      const [startup = ''] = t.proxy.startups();
      assert.match(startup, /search_path/);
      assert.doesNotMatch(startup, /timeout/);
    });

    it('end a wait for a lock', async () => {
      await using t = await openCase({ limits: { lockMs: 200 } });
      const change = "UPDATE t SET v = 'x' WHERE id = 1";

      await t.other.tx(async db => {
        await db.run(change);
        const { error } = await elsewhere.runInAsyncScope(() =>
          failure(() => t.store.run(change))
        );
        assert.equal(error.cause.code, '55P03');
        assert.ok(error instanceof StoreAway);
        assert.ok(!(error instanceof CommitUnknown), 'nothing was saved');
      });
    });

    it('end a transaction that does nothing, and free its locks', async () => {
      await using t = await openCase({ limits: { idleTxMs: 200 } });
      const change = "UPDATE t SET v = 'x' WHERE id = 1";
      let freed = false;

      const { error } = await failure(() =>
        t.store.tx(async db => {
          await db.run(change);
          await t.other.run(change);
          freed = true;
          await db.run(change);
        })
      );

      assert.ok(freed, 'the other change got the row');
      assert.ok(error instanceof StoreAway);
      // Whether the reason arrives before the connection closes is timing.
      assert.match(
        [error.code, ...t.lines].join('\n'),
        /25P03|Connection terminated/
      );
    });

    it('end one while this process is busy, as a database that is away', async () => {
      await using t = await openCase({ limits: { idleTxMs: 200 } });
      const change = "UPDATE t SET v = 'x' WHERE id = 1";

      const { error } = await failure(() =>
        t.store.tx(async db => {
          await db.run(change);
          // The end is not heard of before the next statement is sent.
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 600);
          await db.run(change);
        })
      );

      assert.match(
        `${error.cause?.code} ${error.cause?.message}`,
        /25P03|Connection terminated|EPIPE|ECONNRESET/
      );
      assert.ok(error instanceof StoreAway);
    });

    it('end a statement that takes too long', async () => {
      await using t = await openCase({ limits: { statementMs: 200 } });
      const { error } = await failure(() => t.store.get('SELECT pg_sleep(5)'));

      assert.equal(error.code, '57014');
    });

    it('are longer for whoever waits than for what it waits for', () => {
      const waits = [
        constants.PG_IDLE_TX_MS,
        constants.PG_LOCK_MS,
        constants.PG_POOL_WAIT_MS,
        constants.PG_STATEMENT_MS,
        constants.PG_ANSWER_MS,
      ];

      assert.deepEqual(
        waits,
        waits.toSorted((a, b) => a - b)
      );
      // One member that vanished after another.
      assert.ok(constants.PG_LOCK_MS >= 2 * constants.PG_IDLE_TX_MS);
    });

    it('end the wait for a free connection', async () => {
      await using t = await openCase({ max: 1, limits: { poolWaitMs: 200 } });

      await t.store.tx(async () => {
        // Outside of the transaction, whose connection is the only one.
        const { error } = await elsewhere.runInAsyncScope(() =>
          failure(() => t.store.get('SELECT 1'))
        );
        assert.ok(error instanceof StoreAway);
      });
    });

    it('end the wait for a new connection that says nothing more', async () => {
      await using t = await openCase({ limits: { connectMs: 300 } });
      t.proxy.breakAt('SET statement_timeout', 'silence');

      const { ms, error } = await failure(() => t.store.get('SELECT 1'));

      assert.ok(error instanceof StoreAway);
      assert.ok(ms < SOON_MS, `${ms} ms`);
    });

    it('let the system look after a silent connection', async context => {
      const keepAlive = context.mock.method(Socket.prototype, 'setKeepAlive');
      await using t = await openCase();
      await t.store.get('SELECT 1');

      const calls = keepAlive.mock.calls.map(call => call.arguments);
      assert.ok(calls.some(([on, after]) => on === true && after === 10_000));
    });

    it('leave out migrations', async () => {
      await using t = await openCase({
        limits: { lockMs: 50, idleTxMs: 50, statementMs: 50, answerMs: 60 },
      });
      const { promise: held, resolve: release } = Promise.withResolvers();
      const holder = t.other.tx(async db => {
        await db.get('SELECT pg_advisory_xact_lock(?)', [PG_MIGRATION_LOCK]);
        release(undefined);
        await sleep(500);
      });
      await held;

      const migrations = [
        {
          id: 'slow',
          sqlite: '',
          postgres: 'SELECT pg_sleep(0.2)',
          repeatBackfill: true,
          backfill: async (/** @type {Queryable} */ db) => {
            await sleep(200);
            await db.get('SELECT pg_sleep(0.2)');
          },
        },
      ];
      const applied = await migrate(t.store, { migrations });
      await holder;
      assert.deepEqual(applied, ['slow']);

      const again = await migrate(t.store, { migrations });
      assert.deepEqual(again, []);
    });

    it('leave out what the URL says of answers, for a migration', async () => {
      await using t = await openCase({ params: { query_timeout: '100' } });

      await t.store.tx(db => db.get('SELECT pg_sleep(0.4)'), UNLIMITED);
    });
  });

  describe('a database that says nothing', () => {
    it('fails a transaction after one wait, and is asked anew', async () => {
      await using t = await openCase({ limits: { answerMs: 500 } });
      const inside = await failure(() =>
        t.store.tx(async db => {
          t.proxy.silence();
          await db.run("UPDATE t SET v = 'x' WHERE id = 1");
        })
      );

      assert.ok(inside.error instanceof StoreAway);
      assert.match(storeReason(inside.error), /timeout/);
      // Not a second time for the ROLLBACK.
      assert.ok(inside.ms < 1000, `${inside.ms} ms`);

      t.proxy.restore();
      const row = await t.store.get('SELECT v FROM t WHERE id = 1');
      assert.equal(row?.v, 'one');
    });

    it('fails to connect in time', async () => {
      await using t = await openCase({ limits: { connectMs: 300 } });
      t.proxy.silence();
      const { ms } = await failure(() => t.store.get('SELECT 1'));

      assert.ok(ms < SOON_MS, `${ms} ms`);
    });

    it('fails everything at once when it is given up', async () => {
      await using t = await openCase({ max: 2 });
      await t.store.get('SELECT 1');
      t.proxy.silence();
      const waiting = [
        // On an open connection, on one that is opening, and for either.
        failure(() => t.store.get('SELECT 1')),
        failure(() => t.store.tx(db => db.get('SELECT 1'))),
        failure(() => t.store.get('SELECT 1')),
      ];
      await sleep(100);

      t.store.hurry(100);
      await sleep(200);
      assert.match(t.lines.join('\n'), /stopping without it/);

      const later = failure(() => t.store.get('SELECT 1'));
      const failures = await Promise.all([...waiting, later]);
      for (const { ms } of failures) {
        assert.ok(ms < SOON_MS, `${ms} ms`);
      }
      const started = performance.now();
      await t.store.close();
      assert.ok(performance.now() - started < SOON_MS);
    });
  });

  it('is given up in a hurry when it answers but keeps things waiting', async () => {
    await using t = await openCase();
    const change = "UPDATE t SET v = 'x' WHERE id = 1";

    /** What a daemon that is stopping still has to write. */
    const writeOn = async () => {
      void t.store.hurry(400);
      const started = performance.now();
      const steps = Array.from({ length: 10 }, () => () => t.store.run(change));

      for (const step of steps) {
        await failure(step);
      }

      const ms = performance.now() - started;
      assert.ok(ms < 1500, `${ms} ms`);
    };

    await t.other.tx(async db => {
      await db.run(change);
      await elsewhere.runInAsyncScope(writeOn);
    });
  });

  it('keeps the values of rows out of errors and the log', async () => {
    await using t = await openCase();
    await t.store.exec(
      "CREATE FUNCTION f() RETURNS void LANGUAGE plpgsql AS $$ BEGIN EXECUTE 'SELECT nope, ''hush'''; END $$"
    );
    await t.store.exec(
      'ALTER TABLE t ADD CONSTRAINT late UNIQUE (v) DEFERRABLE INITIALLY DEFERRED'
    );
    const log = createLogger({
      destination: new Writable({
        write(chunk, _encoding, done) {
          t.lines.push(String(chunk));
          done();
        },
      }),
    });
    const errors = await Promise.all(
      [
        () =>
          t.store.run(
            "INSERT INTO t VALUES (3, 'hush', NULL), (3, 'hush2', NULL)"
          ),
        () => t.store.run('INSERT INTO t (id, data) VALUES (4, \'"hush"\')'),
        // A JSON value postgres cannot hold: CONTEXT quotes the whole line.
        () =>
          t.store.run('INSERT INTO t VALUES (5, ?, ?::jsonb)', [
            'x',
            '{"a": "hush \\u0000"}',
          ]),
        () => t.store.exec('INSERT INTO t (id, data) VALUES (6, \'"hush"\')'),
        // The query of a function.
        () => t.store.get('SELECT f()'),
        // Found only by the COMMIT.
        () => t.store.tx(db => db.run("UPDATE t SET v = 'hush'")),
      ].map(async call => {
        const { error } = await failure(call);
        log.error({ err: error }, 'failed');
        return error;
      })
    );

    assert.deepEqual(
      errors.map(error => error.code),
      ['E_CONFLICT', '23502', '22P05', '23502', '42703', '23505']
    );
    assert.equal(t.lines.length, errors.length);

    t.proxy.fail({ code: '57P01', message: 'going away', detail: 'hush' });
    await waitUntil(() => t.lines.length > errors.length, { what: 'the loss' });
    assert.match(t.lines.at(-1) ?? '', /57P01.*lost a postgres connection/);
    assert.doesNotMatch(t.lines.join('\n'), /hush/);
    assert.doesNotMatch(inspect(errors, { depth: 9 }), /DETAIL|hush/);
  });
});
