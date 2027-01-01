import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { after, before, describe, it } from 'node:test';
import { setTimeout } from 'node:timers/promises';

import { SQLITE_BUSY_TIMEOUT_MS } from '#store/constants.mjs';
import { besideDaemon } from '#test/beside.mjs';
import { expectJson, startTestDaemon } from '#test/daemon.mjs';
import { routeModules } from '#test/route-modules.mjs';
import { waitUntil } from '#test/wait.mjs';

import { webHeaders } from '../auth/__tests__/session-case.mjs';
import { IN_LINE_GETS } from '../constants.mjs';

/** @import { TestDaemon } from '#test/types.d.ts' */

describe('where a GET request reads', () => {
  /** @type {TestDaemon} */
  let d;

  before(async () => {
    d = await startTestDaemon({ modules: routeModules() });
  });
  after(() => d.stop());

  it('names only routes that exist, and every one that asks for a passkey', () => {
    const gets = d.daemon.server.routes.filter(({ method }) =>
      method.includes('GET')
    );
    const urls = new Set(gets.map(({ url }) => url));
    const unknown = [...IN_LINE_GETS].filter(url => !urls.has(url));
    const missing = gets.filter(
      ({ url, sensitive }) => sensitive && !IN_LINE_GETS.has(url)
    );

    assert.deepEqual({ unknown, missing }, { unknown: [], missing: [] });
  });

  it('answers a page beside a transaction, but lets a route that decides wait for it', async () => {
    const { token } = await d.services.tokens.create({
      label: 'reads',
      role: 'observer',
    });
    /** @type {PromiseWithResolvers<void>} */
    const wrote = Promise.withResolvers();
    /** @type {PromiseWithResolvers<void>} */
    const release = Promise.withResolvers();
    const held = d.services.kv.transaction(async () => {
      await d.services.kv.set('test', 'one', 1);
      wrote.resolve();
      await release.promise;
    });
    await wrote.promise;

    try {
      // Its last use is noted once a minute, which is a write.
      const page = await d.adminFetch('/api/v1/projects');
      await expectJson(page, 200);

      const deciding = d.httpFetch('/api/v1/cluster/info', { token });
      const first = await Promise.race([deciding, setTimeout(200, 'waits')]);
      assert.equal(first, 'waits');

      release.resolve();
      const answer = await deciding;
      await expectJson(answer, 200);
    } finally {
      release.resolve();
      await held;
    }
  });

  it('does not make a page wait for the note of when its sign-in was last used', async () => {
    const { token } = await d.services.tokens.create({
      label: 'fresh',
      role: 'observer',
    });
    const { sessionId } = await d.services.webSessions.create({
      credentialId: null,
      ttlMs: 3_600_000,
    });
    const headers = webHeaders(d.services, sessionId);
    using db = new DatabaseSync(d.daemon.ctx.paths.db, {
      timeout: SQLITE_BUSY_TIMEOUT_MS,
    });
    await besideDaemon(d.daemon.ctx.paths.db, beside =>
      beside.exec(
        'UPDATE web_sessions SET last_seen_at = last_seen_at - 120000'
      )
    );
    const used = () =>
      db
        .prepare(
          'SELECT (SELECT last_used_at FROM api_tokens WHERE label = ?) AS token, (SELECT max(last_seen_at) FROM web_sessions) AS session'
        )
        .get('fresh');
    const old = used();
    /** @type {PromiseWithResolvers<void>} */
    const wrote = Promise.withResolvers();
    /** @type {PromiseWithResolvers<void>} */
    const release = Promise.withResolvers();
    const held = d.services.kv.transaction(async () => {
      await d.services.kv.set('test', 'two', 1);
      wrote.resolve();
      await release.promise;
    });
    await wrote.promise;

    try {
      const pages = Promise.all([
        d.httpFetch('/api/v1/projects', { token }),
        d.httpFetch('/api/v1/projects', { headers }),
      ]);
      const first = await Promise.race([pages, setTimeout(2000, 'waits')]);
      assert.notEqual(first, 'waits');

      const answers = await pages;
      assert.deepEqual(
        answers.map(({ status }) => status),
        [200, 200]
      );
    } finally {
      release.resolve();
      await held;
    }

    // Saved once the transaction ended.
    await waitUntil(() => {
      const row = used();

      return (
        Number(row?.token) > 0 && Number(row?.session) > Number(old?.session)
      );
    });
  });

  it('lets a page see what was saved before it was asked for', async () => {
    for (let i = 0; i < 20; i++) {
      const name = `project-${i}`;
      const made = await d.adminFetch('/api/v1/projects', {
        method: 'POST',
        body: { name, sourceKind: 'path', source: d.home },
      });
      assert.ok(made.status < 500);
      const page = await d.adminFetch('/api/v1/projects');
      const { projects } = await expectJson(page, 200);
      const known = projects.some(
        (/** @type {{ name: string }} */ project) => project.name === name
      );
      assert.equal(known, made.status === 201);
    }
  });
});
