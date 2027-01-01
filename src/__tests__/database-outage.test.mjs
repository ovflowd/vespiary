import assert from 'node:assert/strict';
import { rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { describe, it, mock } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import * as clusterConstants from '#cluster/constants.mjs';
import { createLogger } from '#core/logger.mjs';
import { loadGateConfig } from '#security/gate-config.mjs';
import * as storeConstants from '#store/constants.mjs';
import { openPgProxy } from '#test/pg-proxy.mjs';
import { waitUntil } from '#test/wait.mjs';

import * as constants from '../constants.mjs';

/** @import { Module } from '#src/types.d.ts' */
/** @import { PgProxy, TestDaemon } from '#test/types.d.ts' */

/** Shorter than the shipped ones, in the same order. */
const SILENT_MS = 500;
const ANSWER_MS = 5000;
const LEASE = { ttlMs: 2000, renewMs: 200 };
mock.module('#store/constants.mjs', {
  namedExports: { ...storeConstants, PG_ANSWER_MS: ANSWER_MS },
});
mock.module('#cluster/constants.mjs', {
  namedExports: { ...clusterConstants, ELECTION_DEFAULTS: LEASE },
});
mock.module('../constants.mjs', {
  namedExports: {
    ...constants,
    STORE_STOP_MS: SILENT_MS,
    STORE_RETRY_MS: 50,
    STORE_WAIT_MS: 1000,
  },
});

const { openStore } = await import('#store/index.mjs');
const { startTestDaemon } = await import('#test/daemon.mjs');
const { createTestDatabase, PG_URL } = await import('#test/stores.mjs');
const { createSecurityModule } = await import('#security/index.mjs');

/**
 * What a test's daemon logs.
 *
 * @returns {{ log: ReturnType<typeof createLogger>, text: () => string }} The
 * log, and its text so far
 */
const collectLog = () => {
  let text = '';
  const destination = new Writable({
    write(chunk, _encoding, done) {
      text += chunk;
      done();
    },
  });

  return { log: createLogger({ destination }), text: () => text };
};

/**
 * Restores the way a moment after the daemon was turned away: only then has it
 * tried, which a slow machine takes its time to do.
 *
 * @param {PgProxy} proxy - The way to the database
 * @returns {Promise<void>} Once restored
 */
const restoreAfterATry = async proxy => {
  await proxy.turnedAway;
  await sleep(300);
  proxy.restore();
};

/**
 * A daemon whose database is behind a proxy.
 *
 * @param {(proxy: PgProxy) => void} [before] - Breaks the way before it starts
 * @param {Record<string, string>} [params] - What to add to the store's URL
 * @param {Module[]} [modules] - What it runs
 * @returns {Promise<{ d: TestDaemon, proxy: PgProxy, text: () => string, url: string } & AsyncDisposable>}
 * The daemon, the proxy, the daemon's log and the database past the proxy
 */
const startBehindProxy = async (before, params = {}, modules = []) => {
  await using resources = new AsyncDisposableStack();
  // Not a schema: the lock on people holds for a whole database, and other test
  // files can hold it for longer than this daemon waits for an answer.
  const database = await createTestDatabase(String(PG_URL));
  resources.use(database);
  const proxy = await openPgProxy(database.url);
  resources.use(proxy);
  const { log, text } = collectLog();
  before?.(proxy);
  const url = new URL(proxy.url);
  for (const [name, value] of Object.entries(params)) {
    url.searchParams.set(name, value);
  }
  const d = await startTestDaemon({
    env: { VESPIARY_STORE_URL: url.href },
    log,
    modules,
  });
  resources.use(d);
  const owned = resources.move();

  return {
    d,
    proxy,
    text,
    url: database.url,
    [Symbol.asyncDispose]: () => owned.disposeAsync(),
  };
};

/**
 * Waits for the daemon to lead, or to stop leading.
 *
 * @param {TestDaemon} d - The daemon
 * @param {boolean} leads - What to wait for
 * @returns {Promise<void>}
 */
const untilLeads = (d, leads) =>
  waitUntil(() => d.daemon.ctx.isLeader() === leads, {
    what: leads ? 'the daemon to lead' : 'the daemon to step down',
  });

/**
 * Stops the daemon while its renewals and periodic tasks wait for an answer.
 *
 * @param {TestDaemon} d - The daemon
 * @returns {Promise<number>} How long it took, in ms
 */
const stop = async d => {
  await sleep(LEASE.renewMs * 2);
  const started = performance.now();
  await d.daemon.stop();

  return performance.now() - started;
};

describe('a daemon whose database goes away', { skip: !PG_URL }, () => {
  it('leads again by itself after a restart of the database', async () => {
    await using t = await startBehindProxy();
    await untilLeads(t.d, true);

    t.proxy.refuse();
    await untilLeads(t.d, false);
    const away = await t.d.httpFetch('/readyz');
    assert.equal(away.status, 503);

    t.proxy.restore();
    await untilLeads(t.d, true);
    const back = await t.d.httpFetch('/readyz');
    assert.equal(back.status, 200);
  });

  it('gives its hooks a new rule although the database goes away right after it was saved', async () => {
    await using t = await startBehindProxy(undefined, {}, [
      createSecurityModule(),
    ]);
    const off = t.d.daemon.ctx.events.on('settings.changed', () => {
      t.proxy.refuse();
    });

    await t.d.services.settings.update('security', {
      gate: { extraDeny: ['terraform'] },
    });
    off();

    await waitUntil(
      async () => {
        const file = join(t.d.home, 'gate.json');
        const { extraDeny } = await loadGateConfig({ file });
        return extraDeny.includes('terraform');
      },
      { what: 'gate.json to have the rule' }
    );
    t.proxy.restore();
  });

  it('leads again by itself after the network lost its connections without a word', async () => {
    await using t = await startBehindProxy();
    await untilLeads(t.d, true);

    t.proxy.silence();
    await untilLeads(t.d, false);
    t.proxy.restore();

    await untilLeads(t.d, true);
  });

  it('stops in time although the database is silent', async () => {
    await using t = await startBehindProxy();
    t.proxy.silence();

    const ms = await stop(t.d);

    assert.ok(ms < ANSWER_MS, `stopped after ${ms} ms`);
    assert.match(t.text(), /stopping without it/);
  });

  it('stops in time although its old connections are silent', async () => {
    await using t = await startBehindProxy();
    await untilLeads(t.d, true);
    t.proxy.silence();
    t.proxy.restore();

    const ms = await stop(t.d);

    assert.ok(ms < ANSWER_MS, `stopped after ${ms} ms`);
  });

  it('stops in time although every table is locked', async () => {
    await using t = await startBehindProxy();
    await untilLeads(t.d, true);
    const other = openStore({ driver: 'postgres', url: t.url });

    try {
      await other.tx(async db => {
        const rows = await db.all(
          'SELECT tablename FROM pg_tables WHERE schemaname = current_schema()'
        );
        const names = rows.map(row => row.tablename).join(', ');
        await db.exec(`LOCK TABLE ${names} IN ACCESS EXCLUSIVE MODE`);

        const ms = await stop(t.d);

        assert.ok(ms < ANSWER_MS, `stopped after ${ms} ms`);
        assert.match(t.text(), /stopping without it/);
      });
    } finally {
      await other.close();
    }
  });

  it('stops every step although its URL can no longer be read', async () => {
    const certificate = join(tmpdir(), `outage-${process.pid}.pem`);
    await writeFile(certificate, '');
    await using t = await startBehindProxy(undefined, {
      sslmode: 'disable',
      sslrootcert: certificate,
    });
    await untilLeads(t.d, true);
    const other = openStore({ driver: 'postgres', url: t.url });

    try {
      await rm(certificate);
      await t.d.daemon.stop();

      const row = await other.get(
        "SELECT holder FROM leases WHERE name = 'leader' AND expires_at > ?",
        [Date.now()]
      );
      assert.equal(row, undefined, 'the next member can lead at once');
      assert.match(t.text(), /"stopped"/);
    } finally {
      await other.close();
    }
  });

  it('waits for a database that starts later, and says so', async () => {
    await using t = await startBehindProxy(proxy => {
      proxy.refuse();
      // Only once the daemon has tried: a slow machine takes its time to.
      void restoreAfterATry(proxy);
    });

    await untilLeads(t.d, true);
    assert.match(t.text(), /waiting for the database/);
  });

  it('waits for a database that answers that it is starting up', async () => {
    await using t = await startBehindProxy(proxy => {
      proxy.fail({ code: '57P03', message: 'the server is starting up' });
      void restoreAfterATry(proxy);
    });

    await untilLeads(t.d, true);
    assert.match(
      t.text(),
      /waiting for the database.*the server is starting up/
    );
  });

  it('gives up waiting with the reason', async () => {
    await assert.rejects(
      startBehindProxy(proxy => proxy.refuse()),
      { code: 'E_UNAVAILABLE' }
    );
  });

  it('warns of a database that others on the way can read', async () => {
    const { log, text } = collectLog();
    const url = 'postgres://u:hush@db.invalid/v';

    await assert.rejects(
      startTestDaemon({ env: { VESPIARY_STORE_URL: url }, log })
    );

    assert.match(text(), /not encrypted.*A later version will not start/);
    assert.doesNotMatch(text(), /hush/);
  });

  it('does not wait for a database that refuses it for good', async () => {
    const url = new URL(String(PG_URL));
    url.pathname = '/no_such_database';
    const { log, text } = collectLog();

    await assert.rejects(
      startTestDaemon({ env: { VESPIARY_STORE_URL: url.href }, log }),
      { code: '3D000' }
    );
    assert.doesNotMatch(text(), /waiting/);
  });
});
