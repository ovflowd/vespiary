import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { inspect } from 'node:util';

import { createDeviceFlows } from '#git/device.mjs';
import { hostRequest } from '#git/http.mjs';
import { createFakeHost } from '#test/fake-git-host.mjs';
import { createTestServices } from '#test/services.mjs';

const NOW = Date.parse('2026-12-17T12:00:00Z');

/**
 * A fake GitHub whose token endpoint gives the answers in order.
 *
 * @param {object[]} answers - Token endpoint bodies
 * @returns {ReturnType<typeof createFakeHost>} The host
 */
const github = answers =>
  createFakeHost({
    'POST https://github.com/login/device/code': {
      body: {
        device_code: 'dev-123',
        user_code: 'ABCD-1234',
        verification_uri: 'https://github.com/login/device',
        expires_in: 900,
        interval: 5,
      },
    },
    'POST https://github.com/login/oauth/access_token': () => ({
      body: answers.shift() ?? { error: 'authorization_pending' },
    }),
  });

/**
 * @param {string} id - A person who signs in
 * @returns {{ key: string; actor: string; personId: string; }} The person's principal.
 */
const person = id => ({ key: id, actor: id, personId: id });

describe('git device sign-in', () => {
  it('never forwards device grants on redirects', async () => {
    await hostRequest(
      async (_url, init) => {
        assert.equal(init?.redirect, 'error');
        return Response.json({});
      },
      'https://github.com/login/oauth/access_token',
      { method: 'POST', form: { device_code: 'private' } }
    );
  });

  it('shows a code, polls until the person approves, and stores an oauth account', async () => {
    await using t = await createTestServices();
    const host = github([
      { error: 'authorization_pending' },
      { error: 'slow_down' },
      {
        access_token: 'ghu_user',
        refresh_token: 'ghr_refresh',
        expires_in: 28_800,
      },
    ]);
    const devices = createDeviceFlows({
      services: t.services,
      host: { fetch: host.fetch, now: () => NOW },
      log: { warn() {} },
    });
    const start = await devices.start('admin', {
      label: 'me',
      host: 'github.com',
      hostType: 'github',
      clientId: 'Iv1.abc',
      clientSecret: 'shh',
    });
    assert.equal(start.userCode, 'ABCD-1234');
    assert.equal(start.state, 'waiting');
    assert.deepEqual(host.calls[0]?.body, {
      client_id: 'Iv1.abc',
      scope: 'repo read:user',
    });
    await assert.rejects(() => devices.pollNow(start.id, 'someone else'), {
      code: 'E_NOT_FOUND',
    });
    assert.deepEqual(devices.link(start.id, 'admin'), {
      url: 'https://github.com/login/device',
      hosts: ['github.com'],
      exact: true,
    });
    assert.throws(() => devices.link(start.id, 'someone else'), {
      code: 'E_NOT_FOUND',
    });

    const polled = await devices.pollNow(start.id, 'admin');
    assert.equal(polled.state, 'waiting');
    const polled2 = await devices.pollNow(start.id, 'admin');
    assert.equal(polled2.state, 'waiting');
    const create = t.services.git.createAccount;
    let writes = 0;
    t.services.git.createAccount = async input => {
      writes += 1;
      assert.throws(() => devices.cancel(start.id, 'admin'), {
        code: 'E_CONFLICT',
      });
      return create(input);
    };
    const [done, also] = await Promise.all([
      devices.pollNow(start.id, 'admin'),
      devices.pollNow(start.id, 'admin'),
    ]);
    assert.equal(writes, 1);
    assert.deepEqual(done, also);
    assert.equal(done.state, 'done');
    assert.equal(done.userCode, null);
    assert.throws(() => devices.link(start.id, 'admin'), {
      code: 'E_CONFLICT',
    });
    assert.equal(
      host.calls.at(-1)?.body.grant_type,
      'urn:ietf:params:oauth:grant-type:device_code'
    );

    const account = await t.services.git.getAccount('me');
    assert.equal(account.method, 'oauth');
    assert.equal(account.expiresAt, NOW + 28_800_000);
    const stored = await t.services.secrets.resolve(account.secretRef);
    const secret = JSON.parse(String(stored));
    assert.deepEqual(secret, {
      accessToken: 'ghu_user',
      refreshToken: 'ghr_refresh',
      clientSecret: 'shh',
    });
    devices.stop();
  });

  it('keeps device account creation and re-sign-in in Activity after audit pruning', async () => {
    await using t = await createTestServices();
    const host = github([
      { access_token: 'ghu_first' },
      { access_token: 'ghu_second' },
    ]);
    const devices = createDeviceFlows({
      services: t.services,
      host: { fetch: host.fetch, now: () => NOW },
      log: { warn() {} },
    });
    try {
      for (let i = 0; i < 2; i++) {
        const start = await devices.start('admin', {
          label: 'me',
          host: 'github.com',
          hostType: 'github',
          clientId: 'Iv1.abc',
        });
        const done = await devices.pollNow(start.id, 'admin');
        assert.equal(done.state, 'done');
      }
      const account = await t.services.git.getAccount('me');
      await t.services.audit.prune(Number.MAX_SAFE_INTEGER);
      const history = await t.services.audit.list({ area: 'integrations' });
      assert.deepEqual(
        history.map(row => [row.action, row.target, row.actor, row.via]),
        [
          ['git.account.update', account.id, 'admin', 'device-flow'],
          ['git.account.create', account.id, 'admin', 'device-flow'],
        ]
      );
      assert.doesNotMatch(JSON.stringify(history), /ghu_/);
    } finally {
      devices.stop();
    }
  });

  it('keeps the client secret of an account signed in again without one', async () => {
    await using t = await createTestServices();
    const host = github([
      { access_token: 'ghu_second', refresh_token: 'ghr_2', expires_in: 60 },
      { access_token: 'ghu_third', refresh_token: 'ghr_3', expires_in: 60 },
    ]);
    const devices = createDeviceFlows({
      services: t.services,
      host: { fetch: host.fetch, now: () => NOW },
      log: { warn() {} },
    });
    await t.services.git.createAccount({
      label: 'me',
      host: 'github.com',
      hostType: 'github',
      method: 'oauth',
      clientId: 'Iv1.abc',
      secret: JSON.stringify({
        accessToken: 'ghu_first',
        refreshToken: 'ghr_1',
        clientSecret: 'shh',
      }),
    });
    /**
     * Signs `me` in again and reads its secret.
     *
     * @param {string | undefined} clientSecret - The sign-in's client secret
     * @returns {Promise<any>} The stored secret
     */
    const signIn = async clientSecret => {
      const start = await devices.start('admin', {
        label: 'me',
        host: 'github.com',
        hostType: 'github',
        clientId: 'Iv1.abc',
        clientSecret,
      });
      const done = await devices.pollNow(start.id, 'admin');
      assert.equal(done.state, 'done');
      const account = await t.services.git.getAccount('me');
      const stored = await t.services.secrets.resolve(account.secretRef);

      return JSON.parse(String(stored));
    };

    await assert.rejects(
      devices.start('admin', {
        label: 'me',
        host: 'github.com',
        hostType: 'github',
        clientId: 'different',
      }),
      { code: 'E_CONFLICT' }
    );
    const kept = await signIn(undefined);
    assert.deepEqual(kept, {
      accessToken: 'ghu_second',
      refreshToken: 'ghr_2',
      clientSecret: 'shh',
    });
    const replaced = await signIn('new');
    assert.equal(replaced.clientSecret, 'new');
    devices.stop();
  });

  it('counts sign-ins asked for at once, and those of people apart', async () => {
    await using t = await createTestServices();
    const host = github([]);
    const devices = createDeviceFlows({
      services: t.services,
      host: { fetch: host.fetch, now: () => NOW },
      log: { warn() {} },
    });
    const input = /** @type {const} */ ({
      label: 'me',
      host: 'github.com',
      hostType: 'github',
      clientId: 'Iv1.abc',
    });
    try {
      const own = await Promise.allSettled(
        Array.from({ length: 12 }, (_, index) =>
          devices.start(person(`pe_${index % 3}`), input)
        )
      );
      assert.equal(own.filter(item => item.status === 'fulfilled').length, 3);
      const shared = await Promise.allSettled(
        Array.from({ length: 12 }, () => devices.start('admin', input))
      );
      const refused = shared.filter(item => item.status === 'rejected');
      assert.equal(refused.length, 4);
      assert.match(refused[0]?.reason.message, /too many device sign-ins/);
      assert.equal(host.calls.length, 11, 'the refused ones ask no host');

      // One that could not start leaves its place to the next.
      const other = person('pe_other');
      await assert.rejects(
        devices.start(other, { ...input, clientId: undefined }),
        { code: 'E_INVALID' }
      );
      const next = await devices.start(other, input);
      assert.equal(next.state, 'waiting');
    } finally {
      devices.stop();
    }
  });

  it('discards a grant that arrives after cancellation', async () => {
    await using t = await createTestServices();
    const host = github([{ access_token: 'ghu_late' }]);
    const devices = createDeviceFlows({
      services: t.services,
      host: { fetch: host.fetch, now: () => NOW },
      log: { warn() {} },
    });
    const start = await devices.start('admin', {
      label: 'late',
      host: 'github.com',
      hostType: 'github',
      clientId: 'x',
    });
    const polling = devices.pollNow(start.id, 'admin');
    devices.cancel(start.id, 'admin');
    const end = await polling;
    const accounts = await t.services.git.listAccounts();
    devices.stop();
    assert.deepEqual(accounts, []);
    assert.equal(end.state, 'cancelled');
  });

  it('cancels overlapping polls during the last account lookup', async () => {
    await using t = await createTestServices();
    const host = github([{ access_token: 'ghu_late' }]);
    const devices = createDeviceFlows({
      services: t.services,
      host: { fetch: host.fetch, now: () => NOW },
      log: { warn() {} },
    });
    const start = await devices.start('admin', {
      label: 'late',
      host: 'github.com',
      hostType: 'github',
      clientId: 'x',
    });
    const list = t.services.git.listAccounts;
    let calls = 0;
    t.services.git.listAccounts = async () => {
      calls += 1;
      devices.cancel(start.id, 'admin');
      return list();
    };
    const polls = await Promise.all([
      devices.pollNow(start.id, 'admin'),
      devices.pollNow(start.id, 'admin'),
    ]);
    const accounts = await list();
    devices.stop();
    assert.equal(calls, 1);
    assert.deepEqual(
      polls.map(view => view.state),
      ['cancelled', 'cancelled']
    );
    assert.deepEqual(accounts, []);
  });

  it('keeps echoed device credentials out of poll warnings and their causes', async () => {
    await using t = await createTestServices();
    const host = github([]);
    const warnings = /** @type {string[]} */ ([]);
    const devices = createDeviceFlows({
      services: t.services,
      host: {
        fetch: async (url, init) => {
          if (url.endsWith('access_token')) {
            throw new Error(
              'device dev-123 failed with Authorization: Basic leaked'
            );
          }

          return host.fetch(url, init);
        },
        now: () => NOW,
      },
      log: {
        warn: (/** @type {unknown} */ data) => warnings.push(inspect(data)),
      },
    });
    const start = await devices.start('admin', {
      label: 'me',
      host: 'github.com',
      hostType: 'github',
      clientId: 'Iv1.abc',
    });
    await devices.pollNow(start.id, 'admin');
    devices.stop();
    assert.match(warnings.join(), /redacted/);
    assert.doesNotMatch(warnings.join(), /dev-123|leaked/);
  });

  it('ends on a denial, can be cancelled, and refuses hosts without the flow', async () => {
    await using t = await createTestServices();
    const host = github([
      {
        error: 'access_denied',
        error_description: 'The user denied it dev-123 glpat-leaked',
      },
    ]);
    const devices = createDeviceFlows({
      services: t.services,
      host: { fetch: host.fetch, now: () => NOW },
      log: { warn() {} },
    });
    const input = /** @type {const} */ ({
      label: 'me',
      host: 'github.com',
      hostType: 'github',
      clientId: 'x',
    });
    const denied = await devices.start('admin', input);
    const ended = await devices.pollNow(denied.id, 'admin');
    assert.equal(ended.state, 'failed');
    assert.match(String(ended.detail), /^The user denied it/);
    assert.doesNotMatch(String(ended.detail), /dev-123|leaked/);

    const cancelled = await devices.start('admin', input);
    assert.equal(devices.cancel(cancelled.id, 'admin').state, 'cancelled');
    await assert.rejects(
      devices.start('admin', {
        ...input,
        hostType: /** @type {any} */ ('gitea'),
      }),
      { code: 'E_INVALID' }
    );
    const accounts = await t.services.git.listAccounts();
    assert.deepEqual(accounts, []);
    devices.stop();
  });

  it('refuses a host whose sign-in link is not https', async () => {
    await using t = await createTestServices();
    for (const link of [
      'javascript:alert(1)',
      'http://github.com/login',
      'https://other.example/login',
      'https://user@github.com/login',
      '',
    ]) {
      const host = createFakeHost({
        'POST https://github.com/login/device/code': {
          body: {
            device_code: 'dev-123',
            user_code: 'ABCD-1234',
            verification_uri: link,
          },
        },
      });
      const devices = createDeviceFlows({
        services: t.services,
        host: { fetch: host.fetch, now: () => NOW },
        log: { warn() {} },
      });
      await assert.rejects(
        devices.start('admin', {
          label: 'me',
          host: 'github.com',
          hostType: 'github',
          clientId: 'x',
        }),
        { code: 'E_INVALID', message: /no https link/ }
      );
      devices.stop();
    }
  });

  it('falls back to the plain link when the one with the code is not https', async () => {
    await using t = await createTestServices();
    const host = createFakeHost({
      'POST https://github.com/login/device/code': {
        body: {
          device_code: 'dev-123',
          user_code: 'ABCD-1234',
          verification_uri: 'https://github.com/login/device',
          verification_uri_complete: 'javascript:alert(1)',
        },
      },
    });
    const devices = createDeviceFlows({
      services: t.services,
      host: { fetch: host.fetch, now: () => NOW },
      log: { warn() {} },
    });
    const start = await devices.start('admin', {
      label: 'me',
      host: 'github.com',
      hostType: 'github',
      clientId: 'x',
    });
    assert.equal(start.verificationUri, 'https://github.com/login/device');
    devices.stop();
  });
});
