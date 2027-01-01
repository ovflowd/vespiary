import assert from 'node:assert/strict';
import { it } from 'node:test';

import { createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

const HOUR_MS = 3_600_000;

for (const driver of DRIVERS) {
  it(`does not blame a new key for what the old one ran into (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const { accounts } = t.services;
    const account = await accounts.create({
      provider: 'claude',
      label: 'main',
      authKind: 'api_key',
      secret: 'old-made-up-key',
    });
    const held = account.secret.fingerprint;
    await accounts.update(account.id, { secret: 'new-made-up-key' });

    await accounts.setError(account.id, 'Authentication failed', { held });
    await accounts.setCooldown(account.id, {
      until: t.clock.now() + HOUR_MS,
      error: 'usage limit: weekly',
      held,
    });
    const picked = await accounts.resolve('claude', {});
    assert.equal(picked.account?.id, account.id);
    assert.equal(picked.account.lastError, null);
    assert.equal(picked.account.cooldownUntil, null);

    await accounts.setError(account.id, 'Authentication failed', {
      held: picked.account.secret.fingerprint,
    });
    const refused = await accounts.get(account.id);
    assert.equal(refused.lastErrorClass, 'auth', 'the key it has now');
  });

  it(`blames an account without a key, and one of an older daemon's job (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const { accounts } = t.services;
    for (const [label, held] of /** @type {const} */ ([
      ['login', null],
      ['older', undefined],
    ])) {
      const { id } = await accounts.create({
        provider: 'claude',
        label,
        authKind: 'cli_login',
      });
      await accounts.setError(id, 'Authentication failed', { held });
      const refused = await accounts.get(id);
      assert.equal(refused.lastErrorClass, 'auth', label);
    }
  });

  it(`does not store the test of an old Git token for the new one (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const { git } = t.services;
    const { id } = await git.createAccount({
      label: 'work',
      host: 'github.com',
      hostType: 'github',
      method: 'token',
      secret: 'old-made-up-token',
    });
    const tested = await git.getAccount(id);
    await git.updateAccount(id, { secret: 'new-made-up-token' });
    await git.recordAccountCheck(id, {
      check: { status: 'fail', at: t.clock.now(), detail: '401', missing: [] },
      expiresAt: t.clock.now() + HOUR_MS,
      tested,
    });
    const after = await git.getAccount(id);
    assert.equal(after.expiresAt, null);
    assert.equal(after.lastCheck, null);
  });
}
