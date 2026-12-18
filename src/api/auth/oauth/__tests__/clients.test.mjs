import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { createTestServices } from '#test/services.mjs';

import { clientCredentials, registerClient } from '../clients.mjs';
import { OAuthError } from '../errors.mjs';
import { parseParams, tokenForm } from '../forms.mjs';
import { challengeOf, exchangeCode, tokenScope } from '../grants.mjs';
import { createOAuthStore } from '../store.mjs';

const METADATA = {
  redirect_uris: ['http://127.0.0.1:9/callback'],
  token_endpoint_auth_method: 'none',
};

/**
 * Basic credentials as a client sends them.
 *
 * @param {string} pair - `id:secret`, already percent-encoded
 * @returns {string} The Authorization header
 */
const basic = pair => `Basic ${Buffer.from(pair).toString('base64')}`;

describe('OAuth client registration and credentials', () => {
  it('forgets the oldest client that never got a token when full, and refuses once all have', async () => {
    await using t = await createTestServices();
    const store = createOAuthStore({ services: t.services, clock: t.clock });
    const deps = { store, clock: t.clock, maxClients: 2 };

    const first = await registerClient(deps, METADATA);
    t.clock.advance(1000);
    const second = await registerClient(deps, METADATA);
    const used = await store.getClient(String(second.client_id));
    assert.ok(used);
    await store.touchClient(used);
    t.clock.advance(1000);

    const third = await registerClient(deps, METADATA);
    const left = await store.listClients();
    assert.deepEqual(
      left.map(client => client.id),
      [second.client_id, third.client_id],
      'the unused first client made room; the used one stayed'
    );
    const forgotten = await store.getClient(String(first.client_id));
    assert.equal(forgotten, null);

    const newest = await store.getClient(String(third.client_id));
    assert.ok(newest);
    await store.touchClient(newest);
    await assert.rejects(
      registerClient(deps, METADATA),
      error =>
        error instanceof OAuthError &&
        error.error === 'invalid_client_metadata' &&
        /2 clients are registered/.test(error.message)
    );
  });

  it('refuses redirect URIs a browser would not hand to the client', async () => {
    await using t = await createTestServices();
    const store = createOAuthStore({ services: t.services, clock: t.clock });
    const deps = { store, clock: t.clock };

    for (const uri of [
      'ftp://a.example/cb',
      'ws://127.0.0.1:9/cb',
      'wss://a.example/cb',
      'mailto:someone@example.com',
      'view-source:https://a.example/cb',
      'http://a.example/cb',
    ]) {
      await assert.rejects(
        registerClient(deps, { ...METADATA, redirect_uris: [uri] }),
        error =>
          error instanceof OAuthError && error.error === 'invalid_redirect_uri',
        uri
      );
    }
    for (const uri of [
      'cursor://anysphere.cursor-mcp/oauth/callback',
      'com.example.app:/oauth',
      'http://localhost:9/callback',
      'https://claude.ai/api/mcp/auth_callback',
    ]) {
      const registered = await registerClient(deps, {
        ...METADATA,
        redirect_uris: [uri],
      });
      assert.deepEqual(registered.redirect_uris, [uri]);
    }
  });

  it('gives a client removed during a token request nothing, and never writes it back', async () => {
    await using t = await createTestServices();
    const store = createOAuthStore({ services: t.services, clock: t.clock });
    const registered = await registerClient(
      { store, clock: t.clock },
      METADATA
    );
    const client = await store.getClient(String(registered.client_id));
    assert.ok(client);
    const verifier = 'v'.repeat(43);
    const now = t.clock.now();
    for (const code of ['first', 'second']) {
      await store.putCode(code, {
        clientId: client.id,
        role: 'operator',
        resource: 'http://127.0.0.1:7700/mcp',
        approvedBy: 'web:person',
        redirectUri: 'http://127.0.0.1:9/callback',
        codeChallenge: challengeOf(verifier),
        createdAt: now,
        expiresAt: now + 60_000,
      });
    }
    // `vespiary mcp clients rm` lands while the access token is created.
    const services = {
      ...t.services,
      tokens: {
        ...t.services.tokens,
        /** @type {typeof t.services.tokens.create} */
        create: async input => {
          const created = await t.services.tokens.create(input);
          await store.removeClient(client.id);

          return created;
        },
      },
    };
    const racing = { services, store, clock: t.clock };
    const form = parseParams(tokenForm, {
      code: 'first',
      code_verifier: verifier,
    });
    await assert.rejects(
      exchangeCode(racing, client, form),
      error => error instanceof OAuthError && error.error === 'invalid_client'
    );
    const gone = await store.getClient(client.id);
    assert.equal(gone, null, 'not written back');
    const grants = await store.grantsOf(client.id);
    assert.deepEqual(grants, []);
    const live = await t.services.tokens.list();
    assert.equal(
      live.some(token => token.scope === tokenScope(client.id)),
      false,
      'the access token issued meanwhile is revoked'
    );

    const touched = await store.touchClient(client);
    assert.equal(touched, false);
    const after = { services: t.services, store, clock: t.clock };
    await assert.rejects(
      exchangeCode(after, client, { ...form, code: 'second' }),
      error => error instanceof OAuthError && error.error === 'invalid_client'
    );
    const still = await t.services.tokens.list();
    assert.equal(still.length, live.length, 'nothing issued after removal');
    const back = await store.getClient(client.id);
    assert.equal(back, null);
  });

  it('answers malformed Basic credentials as a client error, never a crash', () => {
    for (const pair of ['a%zz:b', 'a:%E0%A4%A', 'no-colon']) {
      assert.throws(
        () => clientCredentials(basic(pair), {}),
        error =>
          error instanceof OAuthError &&
          error.error === 'invalid_client' &&
          error.status === 401,
        pair
      );
    }
    assert.deepEqual(clientCredentials(basic('oc%5F1:s%3As'), {}), {
      id: 'oc_1',
      secret: 's:s',
      basic: true,
    });
    assert.deepEqual(clientCredentials(undefined, { client_id: 'oc_2' }), {
      id: 'oc_2',
      secret: null,
      basic: false,
    });
  });

  it('refuses a repeated or oversized parameter as invalid_request', () => {
    assert.deepEqual(parseParams(tokenForm, { code: '', extra: 1 }), {
      code: undefined,
      extra: 1,
    });
    for (const form of [{ code: ['a', 'b'] }, { code: 'x'.repeat(5000) }]) {
      assert.throws(
        () => parseParams(tokenForm, form),
        error =>
          error instanceof OAuthError &&
          error.error === 'invalid_request' &&
          /malformed parameter: code/.test(error.message)
      );
    }
  });
});
