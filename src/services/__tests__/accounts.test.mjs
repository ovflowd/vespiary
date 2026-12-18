import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { createTestServices } from '#test/services.mjs';

/** @type {Awaited<ReturnType<typeof createTestServices>>} */
let t;
beforeEach(async () => {
  t = await createTestServices();
});
afterEach(() => t.cleanup());

describe('accounts service', () => {
  it('hides multiline headers on write and legacy reads', async () => {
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

  it('orders candidates by weight and least recent use, skipping recent errors', async () => {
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
    assert.deepEqual(
      first.map(account => account.label),
      ['b', 'a']
    );
    t.clock.advance(5000);
    const later = await t.services.accounts.candidates('codex', {
      cooldownMs: 5000,
    });
    assert.deepEqual(
      later.map(account => account.label),
      ['c', 'b', 'a']
    );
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
        secret: label,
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
    // Nothing is free: the orchestrator still gets the one back first.
    const fallback = await accounts.pick('claude');
    assert.equal(fallback?.label, 'b');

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
      secret: 'k',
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
    assert.deepEqual(seen, ['k']);
    const after = await t.services.accounts.get(account.id);
    assert.equal(after.lastError, 'invalid key');
  });
});
