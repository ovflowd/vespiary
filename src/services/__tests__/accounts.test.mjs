import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { createTestServices } from '#test/services.mjs';

import { safeLogData } from '../logs.mjs';

/** @type {Awaited<ReturnType<typeof createTestServices>>} */
let t;
beforeEach(async () => {
  t = await createTestServices();
});
afterEach(() => t.cleanup());

describe('accounts service', () => {
  it('removes URL credentials from legacy errors, checks and logs before storage', async () => {
    const { accounts, git } = t.services;
    const { id } = await accounts.create({
      provider: 'codex',
      label: 'login',
      authKind: 'cli_login',
    });
    const account = await git.createAccount({
      label: 'git',
      host: 'host.example',
      hostType: 'gitea',
      method: 'token',
      secret: 'unrelated-key',
    });
    const expected = 'https://host.example/repo';
    for (const separator of [
      ' ',
      '\t',
      '\r',
      '\n',
      '\r\n',
      '\u00a0',
      '\u2003',
      '\u2028',
      '\u2029',
    ]) {
      const detail = `https://alice:example${separator}password@host.example/repo`;
      await t.store.run('UPDATE accounts SET last_error = ? WHERE id = ?', [
        detail,
        id,
      ]);
      const legacy = await accounts.get(id);
      assert.equal(legacy.lastError, expected);

      accounts.registerTester('codex', async () => ({ ok: false, detail }));
      const result = await accounts.test(id);
      assert.equal(result.detail, expected);
      const row = await t.store.get(
        'SELECT last_error FROM accounts WHERE id = ?',
        [id]
      );
      assert.equal(row?.last_error, expected);

      await git.recordAccountCheck(account.id, {
        check: { status: 'fail', at: 1, detail },
      });
      const stored = await t.store.get(
        'SELECT last_check FROM git_accounts WHERE id = ?',
        [account.id]
      );
      assert.equal(JSON.parse(stored?.last_check).detail, expected);
      const read = await git.getAccount(account.id);
      assert.equal(read.lastCheck?.detail, expected);
      assert.equal(safeLogData({ detail }).detail, expected);
    }
  });

  it('hides multiline headers and encoded credentials on write and legacy reads', async () => {
    const { accounts } = t.services;
    const secret = 'fake+/key\nsecond';
    const { id } = await accounts.create({
      provider: 'codex',
      label: 'fake',
      authKind: 'api_key',
      secret,
    });
    for (const header of [
      'x-api-key:',
      'api-key:',
      'anthropic-api-key:',
      'openai-api-key:',
      'x-goog-api-key:',
      'Authorization: Bearer',
      'Proxy-Authorization:',
      'Cookie:',
      'Bearer',
    ]) {
      const error = `failed: ${header} fake-first\r\n fake-second\nthird-line`;
      await accounts.setCooldown(id, { until: t.clock.now() + 1000, error });
      const row = await t.store.get('SELECT last_error FROM accounts');
      assert.doesNotMatch(row?.last_error, /fake-first|fake-second|third-line/);
      await t.store.run('UPDATE accounts SET last_error = ?', [error]);
      const listed = await accounts.list();
      assert.doesNotMatch(
        JSON.stringify(listed),
        /fake-first|fake-second|third-line/
      );
    }
    const bytes = Buffer.from(secret);
    for (const value of [
      secret,
      JSON.stringify(secret).slice(1, -1),
      encodeURIComponent(secret),
      bytes.toString('base64'),
      bytes.toString('base64url'),
      bytes.toString('hex'),
    ]) {
      const error = `echo: ${value}`;
      accounts.registerTester('codex', async () => ({
        ok: false,
        detail: error,
      }));
      const response = await accounts.test(id);
      assert.ok(!response.detail?.includes(value));
      await accounts.setError(id, error);
      const row = await t.store.get('SELECT last_error FROM accounts');
      assert.ok(!row?.last_error.includes(value));
      await t.store.run('UPDATE accounts SET last_error = ?', [error]);
      const saved = await accounts.get(id);
      assert.ok(!saved.lastError?.includes(value));
    }
  });

  it('masks encoded credentials in cooldown storage, legacy reads and verification', async () => {
    const { accounts } = t.services;
    const secret = 'fake+/key';
    const { id } = await accounts.create({
      provider: 'codex',
      label: 'encoded',
      authKind: 'api_key',
      secret,
    });
    for (const [value, masked] of [
      ['fake%2B%2fkey', '[redacted]'],
      ['fake%2b%2Fkey', '[redacted]'],
      [encodeURIComponent(encodeURIComponent(secret)), '[redacted]'],
      [Buffer.from(secret).toString('base64'), '[redacted]'],
      [String.raw`"fake+\/key"`, '"[redacted]"'],
      [String.raw`"fake\u002B/key"`, '"[redacted]"'],
      ['fake+\n/key', '[redacted]'],
      [Buffer.from(`x${secret}!`).toString('base64'), 'eG[redacted]SE='],
    ]) {
      const error = `rejected ${value}`;
      const expected = `rejected ${masked}`;
      await accounts.setCooldown(id, { until: t.clock.now() + 1000, error });
      const row = await t.store.get('SELECT last_error FROM accounts');
      assert.equal(row?.last_error, expected);
      await t.store.run('UPDATE accounts SET last_error = ?', [error]);
      const saved = await accounts.get(id);
      const listed = await accounts.list();
      assert.equal(saved.lastError, expected);
      assert.equal(listed[0]?.lastError, expected);
      accounts.registerTester('codex', async () => ({
        ok: false,
        detail: error,
      }));
      const response = await accounts.test(id);
      assert.equal(response.detail, expected);
    }
  });

  it('preserves ordinary words containing a short credential', async () => {
    const { accounts } = t.services;
    const { id } = await accounts.create({
      provider: 'codex',
      label: 'short',
      authKind: 'api_key',
      secret: 'k',
    });
    await accounts.setError(id, 'invalid key');
    const saved = await accounts.get(id);
    assert.equal(saved.lastError, 'invalid key');
  });

  it('classifies login paths independently of digits and prefers structured failures', async () => {
    const { accounts } = t.services;
    const { id } = await accounts.create({
      provider: 'codex',
      label: 'login',
      authKind: 'cli_login',
    });
    await accounts.setError(
      id,
      'not logged in: CODEX_HOME=/accounts/acc_429abc'
    );
    const login = await accounts.get(id);
    assert.equal(login.lastErrorClass, 'auth');
    for (const detail of [
      'connection reset by peer',
      'ECONNRESET',
      'ETIMEDOUT',
      'ENOTFOUND',
      'EAI_AGAIN',
    ]) {
      await accounts.setError(id, detail);
      const network = await accounts.get(id);
      assert.equal(network.lastErrorClass, 'network');
    }
    for (const detail of [
      'HTTP 429',
      'status 429',
      '429 Too Many Requests',
      'rate limit',
    ]) {
      await accounts.setError(id, detail);
      const limit = await accounts.get(id);
      assert.equal(limit.lastErrorClass, 'limit');
    }
    accounts.registerTester('codex', async () => ({
      ok: false,
      detail: 'rate limit',
      status: 401,
    }));
    await accounts.test(id);
    const rejected = await accounts.get(id);
    assert.equal(rejected.lastErrorClass, 'auth');
    accounts.registerTester('codex', async () => ({
      ok: false,
      detail: 'login required',
      code: 'EAI_AGAIN',
    }));
    await accounts.test(id);
    const offline = await accounts.get(id);
    assert.equal(offline.lastErrorClass, 'network');
  });

  it('passes the pending login home to the tester and records verification', async () => {
    const { accounts } = t.services;
    const { id } = await accounts.create({
      provider: 'codex',
      label: 'pending',
      authKind: 'cli_login',
    });
    accounts.registerTester('codex', async (_account, _secret, stage) => ({
      ok: stage === 'pending-home',
    }));
    const result = await accounts.test(id, 'pending-home');
    assert.equal(result.ok, true);
    const saved = await accounts.get(id);
    assert.equal(saved.lastVerifiedAt, t.clock.now());
  });

  it('discards late successes and failures after a credential replacement', async () => {
    const { accounts } = t.services;
    const { id } = await accounts.create({
      provider: 'codex',
      label: 'race',
      authKind: 'api_key',
      secret: 'fake-original',
    });
    for (const { ok, secret } of [
      { ok: true, secret: 'fake-original' },
      { ok: false, secret: 'fake-original' },
      { ok: true, secret: 'fake-replacement-true' },
      { ok: false, secret: 'fake-replacement-false' },
    ]) {
      accounts.registerTester('codex', async () => {
        await accounts.update(id, { secret });
        await accounts.setCooldown(id, {
          until: t.clock.now() + 1000,
          error: 'new limit',
        });
        return { ok, detail: 'old result' };
      });
      await accounts.test(id);
      const saved = await accounts.get(id);
      assert.equal(saved.lastVerifiedAt, null);
      assert.equal(saved.lastError, 'new limit');
      assert.equal(saved.cooldownUntil, t.clock.now() + 1000);
    }
  });

  it('stores the credential encrypted and exposes only whether it is set', async () => {
    const account = await t.services.accounts.create({
      provider: 'claude',
      label: 'team',
      authKind: 'oauth_token',
      secret: 'sk-ant-oat-123',
    });
    assert.deepEqual(account.secret.set, true);
    assert.match(String(account.secret.fingerprint), /^[0-9a-f]{8}$/);
    const listed = await t.services.accounts.list();
    assert.equal(JSON.stringify(listed).includes('sk-ant-oat-123'), false);
    const credential = await t.services.accounts.credential(account.id);
    assert.equal(credential, 'sk-ant-oat-123');
  });

  it('scrubs test responses, stored cooldowns and legacy diagnostics', async () => {
    const { accounts } = t.services;
    const { id } = await accounts.create({
      provider: 'codex',
      label: 'login',
      authKind: 'cli_login',
    });
    const detail = 'Bearer sk-private123456';
    accounts.registerTester('codex', async () => ({ ok: false, detail }));
    const result = await accounts.test(id);
    assert.doesNotMatch(JSON.stringify(result), /private/);
    await accounts.setCooldown(id, {
      until: t.clock.now() + 1000,
      error: detail,
    });
    const rows = await t.store.all('SELECT last_error FROM accounts');
    assert.doesNotMatch(JSON.stringify(rows), /private/);
    await t.store.run('UPDATE accounts SET last_error = ?', [
      'Headers.append: "private\nvalue" is an invalid header value.',
    ]);
    const list = await accounts.list();
    assert.doesNotMatch(JSON.stringify(list), /private|value/);
  });

  it('records verification without consuming usage or clearing cooldown', async () => {
    const { accounts } = t.services;
    const { id } = await accounts.create({
      provider: 'codex',
      label: 'login',
      authKind: 'cli_login',
    });
    const until = t.clock.now() + 1000;
    await accounts.setCooldown(id, { until, error: 'limit' });
    accounts.registerTester('codex', async () => ({ ok: true }));
    await accounts.test(id);
    const saved = await accounts.get(id);
    assert.equal(saved.lastVerifiedAt, t.clock.now());
    assert.equal(saved.lastUsedAt, null);
    assert.equal(saved.cooldownUntil, until);
    assert.equal(saved.lastError, null);
  });

  it('validates input', async () => {
    await assert.rejects(
      t.services.accounts.create({
        provider: 'claude',
        label: 'x',
        authKind: 'api_key',
      }),
      {
        code: 'E_INVALID',
      }
    );
    await assert.rejects(
      t.services.accounts.create({
        provider: /** @type {any} */ ('gpt'),
        label: 'x',
        authKind: 'cli_login',
      }),
      { code: 'E_INVALID' }
    );
    const login = await t.services.accounts.create({
      provider: 'codex',
      label: 'login',
      authKind: 'cli_login',
    });
    assert.equal(login.secret.set, false);
    const none = await t.services.accounts.credential(login.id);
    assert.equal(none, null);
    await assert.rejects(
      t.services.accounts.create({
        provider: 'codex',
        label: 'login',
        authKind: 'cli_login',
      }),
      {
        code: 'E_CONFLICT',
      }
    );
  });

  it('rotates secrets, updates fields and removes the secret with the account', async () => {
    const account = await t.services.accounts.create({
      provider: 'codex',
      label: 'a',
      authKind: 'api_key',
      secret: 'one',
    });
    await t.services.accounts.setError(account.id, 'rate limited');
    const updated = await t.services.accounts.update(account.id, {
      secret: 'two',
      weight: 5,
      enabled: false,
    });
    assert.equal(updated.weight, 5);
    assert.equal(updated.enabled, false);
    assert.equal(updated.lastError, null);
    const credential = await t.services.accounts.credential(account.id);
    assert.equal(credential, 'two');
    await assert.rejects(
      t.services.accounts.update(account.id, { secret: null }),
      { code: 'E_INVALID' }
    );
    await t.services.accounts.remove(account.id);
    const secrets = await t.services.secrets.list();
    assert.equal(secrets.length, 0);
  });

  it('skips recent errors and restores accounts after cooldown', async () => {
    const a = await t.services.accounts.create({
      provider: 'codex',
      label: 'a',
      authKind: 'api_key',
      secret: 'a',
    });
    await t.services.accounts.create({
      provider: 'codex',
      label: 'b',
      authKind: 'api_key',
      secret: 'b',
    });
    const c = await t.services.accounts.create({
      provider: 'codex',
      label: 'c',
      authKind: 'api_key',
      secret: 'c',
      weight: 3,
    });
    await t.services.accounts.create({
      provider: 'claude',
      label: 'd',
      authKind: 'cli_login',
    });
    await t.services.accounts.markUsed(a.id);
    t.clock.advance(1000);
    await t.services.accounts.setError(c.id, '429');
    const first = await t.services.accounts.candidates('codex', {
      cooldownMs: 5000,
    });
    assert.deepEqual(first.map(account => account.label).toSorted(), [
      'a',
      'b',
    ]);
    t.clock.advance(5000);
    const later = await t.services.accounts.candidates('codex', {
      cooldownMs: 5000,
    });
    assert.deepEqual(later.map(account => account.label).toSorted(), [
      'a',
      'b',
      'c',
    ]);
  });

  it('honors a short usage reset and still cools down a later rate error', async () => {
    const { accounts } = t.services;
    const account = await accounts.create({
      provider: 'codex',
      label: 'only',
      authKind: 'cli_login',
    });
    const until = t.clock.now() + 5 * 60_000;
    await accounts.setCooldown(account.id, { until, error: 'usage limit' });
    t.clock.set(until);
    const available = await accounts.pick('codex');
    assert.equal(available?.id, account.id);
    await accounts.setError(account.id, 'rate limited');
    const cooling = await accounts.pick('codex');
    assert.equal(cooling, null);
  });

  it('caps weights saved before the maximum changed', async () => {
    const { accounts } = t.services;
    const account = await accounts.create({
      provider: 'claude',
      label: 'old',
      authKind: 'cli_login',
    });
    await t.store.run('UPDATE accounts SET weight = 1000 WHERE id = ?', [
      account.id,
    ]);
    const [legacy] = await accounts.pool();
    assert.equal(legacy.weight, 100);
    const updated = await accounts.update(account.id, { weight: 0 });
    assert.equal(updated.weight, 0);
  });

  it('draws proportionally over 1000 seeded picks and keeps zero for pins', async () => {
    const { accounts } = t.services;
    const make = (/** @type {string} */ label, /** @type {number} */ weight) =>
      accounts.create({
        provider: 'claude',
        authKind: 'cli_login',
        label,
        weight,
      });
    const light = await make('light', 1);
    const heavy = await make('heavy', 3);
    const manual = await make('manual', 0);
    const limited = await make('limited', 100);
    await accounts.setCooldown(limited.id, {
      until: t.clock.now() + 3_600_000,
      error: 'weekly limit',
    });
    let seed = 42;
    const random = () => {
      seed = (seed * 16807) % 2147483647;
      return seed / 2147483647;
    };
    let count = 0;
    for (let i = 0; i < 1000; i++) {
      const picked = await accounts.pick('claude', {
        random,
        prefer: manual.id,
      });
      assert.ok(picked?.id === light.id || picked?.id === heavy.id);
      if (picked.id === heavy.id) {
        count++;
      }
    }
    assert.ok(Math.abs(count - 750) < 40, String(count));
    await accounts.update(light.id, { weight: 0 });
    await accounts.update(heavy.id, { weight: 0 });
    const empty = await accounts.pick('claude');
    assert.equal(empty, null);
    const pinned = await accounts.pick('claude', { pinned: manual.id });
    assert.equal(pinned?.id, manual.id);
    await assert.rejects(accounts.pick('claude', { pinned: limited.id }), {
      code: 'E_UNAVAILABLE',
    });
  });

  it('scrubs provider cooldown errors in storage and legacy listings', async () => {
    const { accounts } = t.services;
    const a = await accounts.create({
      provider: 'claude',
      label: 'test',
      authKind: 'api_key',
      secret: 'fake',
    });
    const error = 'Authorization: Bearer opaqueCooldown';
    await accounts.setCooldown(a.id, { until: t.clock.now() + 1000, error });
    const stored = await t.store.get(
      'SELECT last_error FROM accounts WHERE id = ?',
      [a.id]
    );
    assert.doesNotMatch(JSON.stringify(stored), /opaqueCooldown/);
    await t.store.run('UPDATE accounts SET last_error = ? WHERE id = ?', [
      error,
      a.id,
    ]);
    const listed = await accounts.list();
    assert.doesNotMatch(JSON.stringify(listed), /opaqueCooldown/);
  });

  it('rules a usage-limited account out until its reset, and reports exhausted providers', async () => {
    const accounts = t.services.accounts;
    const make = (/** @type {string} */ label) =>
      accounts.create({
        provider: 'claude',
        label,
        authKind: 'api_key',
        secret: `fake-limit-${label}`,
      });
    const a = await make('a');
    const b = await make('b');
    await accounts.create({
      provider: 'codex',
      label: 'free',
      authKind: 'cli_login',
    });
    const now = t.clock.now();
    await accounts.setCooldown(a.id, {
      until: now + 3 * 3_600_000,
      error: 'usage limit: weekly',
    });
    const one = await accounts.get(a.id);
    assert.equal(one.cooldownUntil, now + 3 * 3_600_000);
    assert.equal(one.lastError, 'usage limit: weekly');

    // Long past the 15-minute error cooldown, still out until the reset.
    t.clock.advance(60 * 60_000);
    const left = await accounts.candidates('claude');
    assert.deepEqual(
      left.map(account => account.label),
      ['b']
    );
    const none = await accounts.exhausted();
    assert.deepEqual(none, []);

    await accounts.setCooldown(b.id, {
      until: now + 2 * 3_600_000,
      error: 'usage limit: 5-hour',
    });
    const all = await accounts.exhausted();
    assert.deepEqual(all, [{ provider: 'claude', until: now + 2 * 3_600_000 }]);
    const fallback = await accounts.pick('claude');
    assert.equal(fallback, null);

    t.clock.advance(60 * 60_000);
    const reset = await accounts.exhausted();
    assert.deepEqual(reset, []);
    const back = await accounts.candidates('claude');
    assert.deepEqual(
      back.map(account => account.label),
      ['b']
    );

    // A new credential clears the cooldown.
    await accounts.update(a.id, { secret: 'a2' });
    const cleared = await accounts.get(a.id);
    assert.equal(cleared.cooldownUntil, null);
  });

  it('tests an account through the provider tester', async () => {
    const account = await t.services.accounts.create({
      provider: 'codex',
      label: 'a',
      authKind: 'api_key',
      secret: 'fake-tester-key',
    });
    await assert.rejects(t.services.accounts.test(account.id), {
      code: 'E_UNAVAILABLE',
    });
    /** @type {(string | null)[]} */
    const seen = [];
    t.services.accounts.registerTester(
      'codex',
      async (_account, credential) => {
        seen.push(credential);
        return { ok: false, detail: 'invalid key' };
      }
    );
    const result = await t.services.accounts.test(account.id);
    assert.deepEqual(result, { ok: false, detail: 'invalid key' });
    assert.deepEqual(seen, ['fake-tester-key']);
    const after = await t.services.accounts.get(account.id);
    assert.equal(after.lastError, 'invalid key');
  });
});
