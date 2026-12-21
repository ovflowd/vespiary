import assert from 'node:assert/strict';
import { it } from 'node:test';

import { readyForUse, pendingReviews } from '#services/terms.mjs';
import { startTestDaemon } from '#test/daemon.mjs';
import { createProject, createTestServices } from '#test/services.mjs';
import { acknowledge } from '#test/terms.mjs';
import { TERMS } from '#web/lib/terms.mjs';

import { createIntegrationsModule } from '../index.mjs';
import {
  currentReceipt,
  issueTerms,
  requireTerms,
  recordTerms,
  reviewSettings,
} from '../terms.mjs';

const auth = {
  via: 'web',
  sessionHash: 'session1',
  personId: 'p1',
  personName: 'Rae',
  actor: 'owner',
};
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
      { accepted: true, termsVersion: version },
      { termsAccepted: true },
    ]) {
      await assert.rejects(
        requireTerms(services, /** @type {any} */ ({ auth, body }), '', kind),
        { status: 400 }
      );
    }
    const { challengeId } = await issueTerms(
      services,
      /** @type {any} */ ({ auth, body: { kind } })
    );
    const stale = { challengeId, accepted: true, termsVersion: 'old' };
    await assert.rejects(
      requireTerms(
        services,
        /** @type {any} */ ({ auth, body: stale }),
        '',
        kind
      ),
      {
        status: 409,
        message: /Re-read/,
        details: { kind, termsVersion: version, ...TERMS[kind] },
      }
    );
    const request = /** @type {any} */ ({
      auth,
      body: { challengeId, accepted: true, termsVersion: version },
    });
    const result = await requireTerms(services, request, '', kind);
    assert.deepEqual(request.body, {});
    await recordTerms(services, result, 'sample');
    const stored = await services.kv.get('integration.terms', `${kind}:sample`);
    const update = await services.eventsLog.latest('integration.terms');
    assert.deepEqual(update?.data, { kind });
    const item = { kind, ref: 'sample' };
    const owner = await currentReceipt(services, item, true);
    const reader = await currentReceipt(services, item, false);
    assert.deepEqual(reader, { kind, person: 'Rae', at: stored.at, version });
    assert.deepEqual(owner, { ...reader, personId: auth.personId });
    assert.equal(stored.person, 'Rae');
    assert.equal(stored.version, version);
    const [entry] = await services.audit.list({ action: 'integration.terms' });
    assert.equal(entry.actor, 'p1');
    assert.equal(entry.actorPersonId, auth.personId);
    assert.equal(entry.data.kind, kind);
    assert.equal(entry.data.version, version);
    assert.ok(entry.at);
  });
}
it('refuses bearer tokens and sessions without a person', async () => {
  await using fixture = await createTestServices();
  const { services } = fixture;
  for (const via of ['web', 'token']) {
    const request = /** @type {any} */ ({
      auth: { via, actor: 'agent' },
      body: {
        accepted: true,
        termsVersion: TERMS.claude.version,
        provider: 'claude',
      },
    });
    await assert.rejects(
      requireTerms(services, request, '/accounts'),
      /personal session/
    );
  }
});

it('rejects a mixed settings patch if any reviewed version is stale or absent', async () => {
  await using fixture = await createTestServices();
  const { services } = fixture;
  const providers = { ollama: { model: 'example' }, mlx: { model: 'example' } };
  const ollama = {
    challengeId: 'one',
    accepted: true,
    termsVersion: TERMS.ollama.version,
  };
  const request = /** @type {any} */ ({ auth });
  await assert.rejects(
    reviewSettings(services, request, { providers, termsByKind: { ollama } }),
    { status: 400 }
  );
  await assert.rejects(
    reviewSettings(services, request, {
      providers,
      termsByKind: {
        ollama,
        mlx: { challengeId: 'two', accepted: true, termsVersion: 'old' },
      },
    }),
    { status: 409 }
  );
  const entries = await services.audit.list({ action: 'integration.terms' });
  assert.deepEqual(entries, []);
});

it('checks session, kind and expiry before consuming a challenge', async () => {
  await using fixture = await createTestServices();
  const { services, clock } = fixture;
  const request = /** @type {any} */ ({ auth, body: { kind: 'codex' } });
  const { challengeId, termsVersion, expiresAt } = await issueTerms(
    services,
    request
  );
  const body = { accepted: true, challengeId, termsVersion };
  await assert.rejects(
    requireTerms(
      services,
      { ...request, auth: { ...auth, sessionHash: 'other' }, body },
      '',
      'codex'
    ),
    { status: 403 }
  );
  await assert.rejects(
    requireTerms(
      services,
      { ...request, body: { ...body, termsVersion: TERMS.claude.version } },
      '',
      'claude'
    ),
    /does not match/
  );
  clock.set(expiresAt);
  await assert.rejects(
    requireTerms(services, { ...request, body }, '', 'codex'),
    /expired/
  );
  const entries = await services.audit.list({ action: 'integration.terms' });
  assert.deepEqual(entries, []);
});

it('refuses a replay even after the settings become current', async () => {
  await using fixture = await createTestServices();
  const { services } = fixture;
  const request = /** @type {any} */ ({ auth, body: { kind: 'ollama' } });
  const { challengeId, termsVersion } = await issueTerms(services, request);
  const providers = { ollama: { model: 'example' } };
  const body = { providers, accepted: true, challengeId, termsVersion };
  const save = await reviewSettings(services, request, { ...body });
  await services.settings.update('providers', providers);
  await save();
  await assert.rejects(reviewSettings(services, request, { ...body }), {
    status: 409,
    message: 'this acknowledgement was already used',
  });
  const entries = await services.audit.list({ action: 'integration.terms' });
  assert.equal(entries.length, 1);
});

it('limits standalone terms renewal to installs and removed installable providers', async t => {
  const daemon = await startTestDaemon({
    modules: [createIntegrationsModule()],
  });
  t.after(() => daemon.stop());
  for (const { kind, ref, eligible } of [
    { kind: 'slack', ref: 'removed', eligible: false },
    { kind: 'slack', ref: 'install', eligible: true },
    { kind: 'claude', ref: 'removed', eligible: true },
  ]) {
    const key = `${kind}:${ref}`;
    await daemon.services.kv.set('integration.terms', key, { version: 'old' });
    const unused = await pendingReviews(daemon.services);
    assert.deepEqual(unused, []);
    if (eligible) {
      await readyForUse(daemon.services.kv, kind, 'install');
    }
    const pending = await pendingReviews(daemon.services);
    const id = `install:${kind}`;
    assert.equal(
      pending.some(item => item.id === id),
      eligible,
      key
    );
    const body = await acknowledge(daemon, kind);
    const response = await daemon.adminFetch(
      `/api/v1/integrations/${encodeURIComponent(id)}/terms`,
      { method: 'POST', body }
    );
    assert.equal(response.status, eligible ? 200 : 400, key);
  }
});

for (const [provider, model] of /** @type {const} */ ([
  ['ollama', 'qwen:8b'],
  ['mlx', 'mlx-community/Qwen'],
])) {
  it(`resumes a standalone runtime job after first-use review for ${provider}`, async () => {
    await using daemon = await startTestDaemon({
      modules: [createIntegrationsModule()],
    });
    const { services } = daemon;
    await createProject(services);
    await services.kv.set('integration.review', `${provider}:install`, {
      version: TERMS[provider].version,
    });
    const unused = await pendingReviews(services);
    assert.deepEqual(unused, []);
    const job = await services.queue.enqueue(
      { project: 'demo', title: 'runtime', prompt: 'run', provider, model },
      { by: 'test' }
    );
    const request = { nodeId: 'n1' };
    const held = await services.queue.lease(request);
    assert.equal(held, null);
    const pending = await pendingReviews(services);
    assert.deepEqual(
      pending.map(item => item.id),
      [`install:${provider}`]
    );
    const body = await acknowledge(daemon, provider);
    const response = await daemon.adminFetch(
      `/api/v1/integrations/install%3A${provider}/terms`,
      { method: 'POST', body }
    );
    assert.equal(response.status, 200);
    const cleared = await pendingReviews(services);
    assert.deepEqual(cleared, []);
    const leased = await services.queue.lease(request);
    assert.equal(leased?.id, job.id);
  });
}
