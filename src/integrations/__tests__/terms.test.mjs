import assert from 'node:assert/strict';
import { it } from 'node:test';

import { createTestServices } from '#test/services.mjs';
import { TERMS } from '#web/lib/terms.mjs';

import { integrationKinds } from '../catalog.mjs';
import { requireTerms, recordTerms } from '../terms.mjs';

const auth = { via: 'web', personId: 'p1', personName: 'Rae', actor: 'owner' };
for (const { kind } of integrationKinds()) {
  it(`requires current personal consent and records it for ${kind}`, async () => {
    await using fixture = await createTestServices();
    const { services } = fixture;
    const version = TERMS[kind].version;
    for (const body of [
      {},
      { termsAccepted: false },
      { termsAccepted: 'true' },
      { termsAccepted: true, termsVersion: 'old' },
    ]) {
      assert.throws(() =>
        requireTerms(/** @type {any} */ ({ auth, body }), '', kind)
      );
    }
    const request = /** @type {any} */ ({
      auth,
      body: { termsAccepted: true, termsVersion: version },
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
      body: { termsAccepted: true, provider: 'claude' },
    });
    assert.throws(() => requireTerms(request, '/accounts'), /personal session/);
  }
});
