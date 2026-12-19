import assert from 'node:assert/strict';
import { it } from 'node:test';

import { createTestServices } from '#test/services.mjs';
import { TERMS } from '#web/lib/terms.mjs';

import { requireTerms, recordTerms, reviewSettings } from '../terms.mjs';

const auth = { via: 'web', personId: 'p1', personName: 'Rae', actor: 'owner' };
for (const kind of Object.keys(TERMS)) {
  it(`requires current personal consent and records it for ${kind}`, async () => {
    await using fixture = await createTestServices();
    const { services } = fixture;
    const version = TERMS[kind].version;
    for (const body of [
      {},
      { termsAccepted: false },
      { termsAccepted: 'true' },
      { accepted: true },
      { termsAccepted: true },
    ]) {
      assert.throws(
        () => requireTerms(/** @type {any} */ ({ auth, body }), '', kind),
        { status: 400 }
      );
    }
    const stale = { accepted: true, termsVersion: 'old' };
    assert.throws(
      () => requireTerms(/** @type {any} */ ({ auth, body: stale }), '', kind),
      {
        status: 409,
        message: /Re-read/,
        details: { kind, termsVersion: version, ...TERMS[kind] },
      }
    );
    const request = /** @type {any} */ ({
      auth,
      body: { accepted: true, termsVersion: version },
    });
    const result = requireTerms(request, '', kind);
    assert.deepEqual(request.body, {});
    await recordTerms(services, result, 'sample');
    const stored = await services.kv.get('integration.terms', `${kind}:sample`);
    assert.equal(stored.person, 'Rae');
    assert.equal(stored.version, version);
    const [entry] = await services.audit.list({ action: 'integration.terms' });
    assert.equal(entry.actor, 'p1');
    assert.equal(entry.data.kind, kind);
    assert.equal(entry.data.version, version);
    assert.ok(entry.at);
  });
}
it('refuses bearer tokens and sessions without a person', () => {
  for (const via of ['web', 'token']) {
    const request = /** @type {any} */ ({
      auth: { via, actor: 'agent' },
      body: {
        accepted: true,
        termsVersion: TERMS.claude.version,
        provider: 'claude',
      },
    });
    assert.throws(() => requireTerms(request, '/accounts'), /personal session/);
  }
});

it('rejects a mixed settings patch if any reviewed version is stale or absent', async () => {
  await using fixture = await createTestServices();
  const { services } = fixture;
  const providers = { ollama: { model: 'example' }, mlx: { model: 'example' } };
  const ollama = { accepted: true, termsVersion: TERMS.ollama.version };
  const request = /** @type {any} */ ({ auth });
  await assert.rejects(
    reviewSettings(services, request, { providers, termsByKind: { ollama } }),
    { status: 400 }
  );
  await assert.rejects(
    reviewSettings(services, request, {
      providers,
      termsByKind: { ollama, mlx: { accepted: true, termsVersion: 'old' } },
    }),
    { status: 409 }
  );
  const entries = await services.audit.list({ action: 'integration.terms' });
  assert.deepEqual(entries, []);
});
