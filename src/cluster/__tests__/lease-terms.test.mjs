import assert from 'node:assert/strict';
import { it } from 'node:test';

import { pendingReviews } from '#services/terms.mjs';
import { createProject, createTestServices } from '#test/services.mjs';
import { TERMS } from '#web/lib/terms.mjs';

import {
  recordHeldTerms,
  satelliteReadiness,
  termsOffer,
} from '../lease-terms.mjs';

for (const provider of /** @type {const} */ (['codex', 'claude'])) {
  it(`requires a reviewed satellite pin for ${provider}`, async () => {
    await using primary = await createTestServices();
    await using satellite = await createTestServices();
    await createProject(primary.services);
    await primary.services.nodes.register({
      id: 'sat',
      name: 'sat',
      role: 'satellite',
      version: '1',
    });
    const input = /** @type {const} */ ({
      provider,
      label: 'legacy',
      authKind: 'api_key',
      secret: 'test',
    });
    const pin = await primary.services.accounts.create(input);
    const { accounts, kv } = satellite.services;
    const other = await accounts.create(input);
    assert.notEqual(pin.id, other.id);
    const key = `${provider}:${pin.id}`;
    const otherKey = `${provider}:${other.id}`;
    await primary.services.kv.set('integration.terms', key, { version: 'old' });
    await kv.set('integration.terms', otherKey, { version: 'old' });
    const job = await primary.services.queue.enqueue(
      {
        project: 'demo',
        title: 'pin',
        prompt: 'run',
        provider,
        accountId: pin.id,
        maxAttempts: 1,
      },
      { by: 'test' }
    );
    const lease = async (legacy = false) => {
      const offer = await termsOffer({ accounts }, !legacy);
      const { satelliteReady, held } = satelliteReadiness(offer.pendingTerms);
      const result = await primary.services.queue.lease({
        nodeId: 'sat',
        noFileProjects: true,
        unavailable: {},
        satelliteReady,
      });
      await recordHeldTerms({ accounts }, offer.pendingTerms, [...held]);
      return result;
    };
    const unknown = await lease();
    assert.equal(unknown, null);
    const receipt = { version: TERMS[provider].version };
    await kv.set('integration.terms', otherKey, receipt);
    const different = await lease();
    assert.equal(different, null);
    const legacy = await lease(true);
    assert.equal(legacy, null);
    const primaryReviews = await pendingReviews(primary.services);
    assert.deepEqual(primaryReviews, []);
    const satelliteReviews = await pendingReviews(satellite.services);
    assert.deepEqual(satelliteReviews, []);

    // Simulate provisioning the same account on the satellite.
    await satellite.store.run('UPDATE accounts SET id = ? WHERE id = ?', [
      pin.id,
      other.id,
    ]);
    await kv.set('integration.terms', key, { version: 'old' });
    const unreviewed = await lease();
    assert.equal(unreviewed, null);
    const pending = await pendingReviews(satellite.services);
    assert.deepEqual(
      pending.map(item => item.id),
      [`agent:${pin.id}`]
    );
    await kv.set('integration.terms', key, receipt);
    await accounts.update(pin.id, { enabled: false });
    const disabled = await lease();
    assert.equal(disabled, null);
    const waiting = await primary.services.jobs.get(job.id);
    assert.equal(waiting.state, 'queued');
    assert.equal(waiting.attempts, 0);
    await accounts.update(pin.id, { enabled: true });
    const leased = await lease();
    assert.equal(leased?.id, job.id);
    const picked = await accounts.pick(provider, { pinned: pin.id });
    assert.equal(picked?.id, pin.id);
  });
}

it('checks the terms of the satellite account that would run', async () => {
  await using satellite = await createTestServices();
  const { accounts, kv } = satellite.services;
  const signedOut = await accounts.create({
    provider: 'codex',
    label: 'signed out',
    authKind: 'cli_login',
  });
  const usable = await accounts.create({
    provider: 'codex',
    label: 'usable',
    authKind: 'api_key',
    secret: 'test',
  });
  const receipt = { version: TERMS.codex.version };
  await kv.set('integration.terms', `codex:${signedOut.id}`, receipt);
  await kv.set('integration.terms', `codex:${usable.id}`, { version: 'old' });

  for (const pinned of [null, 'primary']) {
    const { pendingTerms } = await termsOffer({ accounts }, true);
    const { satelliteReady, held } = satelliteReadiness(pendingTerms);
    assert.equal(satelliteReady?.('codex', pinned, true), false);
    assert.deepEqual([...held], ['codex']);
    await recordHeldTerms({ accounts }, pendingTerms, [...held]);
    const pending = await pendingReviews(satellite.services);
    assert.deepEqual(
      pending.map(item => item.id),
      [`agent:${usable.id}`]
    );
  }

  await kv.set('integration.terms', `codex:${usable.id}`, receipt);
  const { pendingTerms } = await termsOffer({ accounts }, true);
  const { satelliteReady } = satelliteReadiness(pendingTerms);
  assert.equal(satelliteReady?.('codex', null), true);
  assert.equal(satelliteReady?.('codex', 'primary', true), true);
  assert.equal(satelliteReady?.('codex', 'primary', false), false);
  const picked = await accounts.pick('codex', { availableOnly: true });
  assert.equal(picked?.id, usable.id);
});

it('leases a failover pin only to a satellite with a usable managed account', async () => {
  await using primary = await createTestServices();
  await using satellite = await createTestServices();
  await createProject(primary.services);
  await primary.services.nodes.register({
    id: 'sat',
    name: 'sat',
    role: 'satellite',
    version: '1',
  });
  const input = /** @type {const} */ ({
    provider: 'claude',
    label: 'team',
    authKind: 'api_key',
    secret: 'test',
  });
  const pin = await primary.services.accounts.create(input);
  const { queue, jobs } = primary.services;
  const job = await queue.enqueue(
    {
      project: 'demo',
      title: 'soft',
      prompt: 'run',
      provider: 'claude',
      accountId: pin.id,
      accountFailover: true,
      maxAttempts: 1,
    },
    { by: 'test' }
  );
  const { accounts, kv } = satellite.services;
  const lease = async () => {
    const { pendingTerms } = await termsOffer({ accounts }, true);
    return queue.lease({
      nodeId: 'sat',
      noFileProjects: true,
      unavailable: {},
      satelliteReady: satelliteReadiness(pendingTerms).satelliteReady,
    });
  };
  const standalone = await lease();
  assert.equal(standalone, null, 'its CLI login cannot stand in for a pin');
  const waiting = await jobs.get(job.id);
  assert.equal(waiting.attempts, 0);

  const other = await accounts.create(input);
  await kv.set('integration.terms', `claude:${other.id}`, {
    version: TERMS.claude.version,
  });
  await accounts.update(other.id, { enabled: false });
  const disabled = await lease();
  assert.equal(disabled, null);
  await accounts.update(other.id, { enabled: true, weight: 0 });
  const kept = await lease();
  assert.equal(kept, null, 'an account kept for its own pins cannot stand in');
  await accounts.update(other.id, { weight: 1 });
  const leased = await lease();
  assert.equal(leased?.id, job.id);
  const picked = await accounts.pick('claude', {
    pinned: pin.id,
    accountFailover: true,
    availableOnly: true,
  });
  assert.equal(picked?.id, other.id);
});
