import assert from 'node:assert/strict';
import { createECDH } from 'node:crypto';
import { it } from 'node:test';

import { createLogger } from '#core/logger.mjs';
import { expectJson, startTestDaemon } from '#test/daemon.mjs';
import { createTestSchema, DRIVERS, PG_URL } from '#test/stores.mjs';

import { testSession } from '../auth/__tests__/session-case.mjs';

for (const driver of DRIVERS) {
  it(`${driver} keeps push enrollment private and requires recent confirmation`, async t => {
    await using schema = await (driver === 'postgres' && PG_URL
      ? createTestSchema(PG_URL)
      : null);
    let output = '';
    await using d = await startTestDaemon({
      env: schema ? { VESPIARY_STORE_URL: schema.url } : {},
      log: createLogger({
        destination: {
          write(line) {
            output += line;
          },
        },
      }),
    });
    const { people, settings, tokens, audit, webSessions } = d.services;
    const origin = 'https://hive.example';
    await settings.update('dashboard', { origins: [origin] });
    const path = '/api/v1/notifications/push';
    const endpoint = 'https://fcm.googleapis.com/wp/private-value';
    const keys = {
      auth: Buffer.alloc(16, 7).toString('base64url'),
      p256dh: createECDH('prime256v1').generateKeys().toString('base64url'),
    };
    const input = { endpoint, keys, label: 'Desk' };
    const real = fetch;
    let sent = 0;
    let accepts = 201;
    t.mock.method(
      globalThis,
      'fetch',
      /** @type {typeof fetch} */ (
        async (url, init) => {
          if (String(url).startsWith(d.url)) {
            return real(url, init);
          }
          assert.equal(String(url), endpoint);
          sent++;
          return new Response('private-value', { status: accepts });
        }
      )
    );
    const a = await people.create({ name: 'Ann', roles: ['owner'] });
    const b = await people.create({ name: 'Bob', roles: ['owner'] });
    const ann = await testSession(d.services, {
      personId: a.id,
      credentialId: 'ann',
      userLabel: 'desk',
    });
    const bob = await testSession(d.services, {
      personId: b.id,
      credentialId: 'bob',
      userLabel: 'other',
    });
    /** Call as the given browser.
     * @param {Record<string, string>} signed - Session headers
     * @param {string} [suffix] - Subpath
     * @param {object} [body] - POST data
     * @param {number} [status] - Expected status
     * @returns {Promise<any>} Parsed response
     */
    const call = async (signed, suffix = '', body, status = 200) => {
      const read = suffix ? 'DELETE' : 'GET';
      const response = await d.httpFetch(path + suffix, {
        method: body ? 'POST' : read,
        headers: {
          ...signed,
          origin,
          ...(body && { 'content-type': 'application/json' }),
        },
        body: JSON.stringify(body),
      });
      const answer = await expectJson(response, status);
      output += JSON.stringify(answer);
      return answer;
    };
    const socket = await d.adminFetch(path);
    assert.equal(socket.status, 403);
    const { token } = await tokens.create({ role: 'admin', label: 'admin' });
    const denied = await d.httpFetch(path, { token });
    assert.equal(denied.status, 403);
    const cluster = d.daemon.ctx.config.cluster;
    const mode = cluster.mode;
    cluster.mode = 'satellite';
    await call(ann.headers, '', undefined, 409);
    cluster.mode = mode;
    await call(
      ann.headers,
      '',
      { ...input, endpoint: 'https://localhost' },
      400
    );
    // More than one delivery looks at, so the rest must be known too.
    for (let i = 0; i < 501; i++) {
      await d.services.requests.post({
        fromLabel: 'test',
        source: 'cli',
        text: `May I ${i}?`,
      });
    }
    const { id, sent: greeted } = await call(ann.headers, '', input);
    assert.ok(id);
    assert.equal(greeted, true);
    assert.equal(sent, 1);
    const [known] = await d.services.pushDevices.due(a.id);
    assert.equal(known?.seen.size, 501);
    const mine = await call(ann.headers);
    assert.ok(mine.publicKey);
    assert.deepEqual(Object.keys(mine.devices[0]).toSorted(), [
      'broken',
      'createdAt',
      'id',
      'label',
      'lastSentAt',
    ]);
    const theirs = await call(bob.headers);
    assert.deepEqual(theirs.devices, []);
    const check = await call(bob.headers, '/check', { endpoint });
    assert.deepEqual(check, { mine: false });
    await call(bob.headers, '', input, 409);
    await call(bob.headers, `/${id}/test`, {}, 404);
    await call(bob.headers, `/${id}`, undefined, 404);
    const test = await call(ann.headers, `/${id}/test`, {});
    assert.deepEqual(test, { id, sent: true });
    assert.equal(sent, 2);
    const second = await testSession(d.services, {
      personId: a.id,
      credentialId: 'phone',
      userLabel: 'phone',
    });
    const own = await call(second.headers, '/check', { endpoint });
    assert.deepEqual(own, { mine: true, id, broken: false });
    accepts = 403;
    const refused = await call(second.headers, `/${id}/test`, {});
    assert.deepEqual(refused, { id, sent: false });
    const broken = await call(second.headers, '/check', { endpoint });
    assert.deepEqual(broken, { mine: true, id, broken: true });
    const again = await call(second.headers, '', input);
    assert.deepEqual(again, { id, sent: false });
    accepts = 201;
    await call(second.headers, '', input);
    const repaired = await call(second.headers, '/check', { endpoint });
    assert.equal(repaired.broken, false);
    await webSessions.revoke(ann.sessionId);
    const future = d.daemon.ctx.clock.now() + 601000;
    t.mock.method(d.daemon.ctx.clock, 'now', () => future);
    const stale = await call(second.headers, '', input, 403);
    assert.equal(stale.error.code, 'E_CONFIRM');
    await call(second.headers, `/${id}`, undefined, 200);
    const rows = await audit.list({ limit: 100 });
    const actions = rows.filter(row => row.action.startsWith('push.'));
    assert.deepEqual(actions.map(row => row.action).toSorted(), [
      'push.enroll',
      'push.enroll',
      'push.enroll',
      'push.remove',
    ]);
    for (const entry of actions) {
      assert.equal(entry.target, id);
      assert.deepEqual(entry.data, { label: 'Desk' });
    }
    output += JSON.stringify(rows);
    for (const value of [
      endpoint,
      'private-value',
      keys.auth,
      keys.p256dh,
      'vapid t=',
      'eyJhbGci',
    ]) {
      assert.ok(!output.includes(value));
    }
  });
}
