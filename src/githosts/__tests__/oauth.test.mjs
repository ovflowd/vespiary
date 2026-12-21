import assert from 'node:assert/strict';
import { generateKeyPairSync, hash } from 'node:crypto';
import { describe, it } from 'node:test';

import Fastify from 'fastify';

import { createLogger } from '#core/logger.mjs';
import { registerRequestHooks } from '#src/api/hooks.mjs';
import { registerWebRoutes } from '#src/api/routes/web.mjs';
import { createFakeHost } from '#test/fake-git-host.mjs';
import { createTestServices } from '#test/services.mjs';
import { TERMS } from '#web/lib/terms.mjs';

import { targetOf } from '../adapters.mjs';
import { finishBrowserOAuth, startBrowserOAuth } from '../browser-oauth.mjs';
import { createManagedAccount } from '../sign-in.mjs';

const NOW = Date.UTC(2026, 11, 19);

/**
 * Create a scoped fake Gitea login and verify the PKCE binding.
 * @param {string} baseUrl - Installation root
 */
const browserRoundTrip = async baseUrl => {
  await using fixture = await createTestServices();
  await fixture.services.settings.update(
    'instance',
    { publicUrl: 'https://vespiary.example.test' },
    { by: 'owner' }
  );
  let challenge = '';
  const host = createFakeHost({
    [`GET ${baseUrl}/api/v1/version`]: { body: { version: '1.24.0' } },
    [`GET ${baseUrl}/api/v1/user`]: ({ headers }) => {
      assert.equal(headers.authorization, 'Bearer access-value');
      return {
        body: { login: 'release-bot' },
        headers: { 'x-oauth-scopes': 'read:user,read:organization' },
      };
    },
    [`GET ${baseUrl}/api/v1/user/repos`]: { body: [] },
    [`GET ${baseUrl}/api/v1/user/orgs`]: { body: [] },
    [`POST ${baseUrl}/login/oauth/access_token`]: ({ body }) => {
      assert.equal(hash('sha256', body.code_verifier, 'base64url'), challenge);
      assert.equal(
        body.redirect_uri,
        'https://vespiary.example.test/integrations/git'
      );
      assert.equal(body.code, 'provider-code');
      return {
        body: {
          access_token: 'access-value',
          refresh_token: 'refresh-value',
          expires_in: 3600,
        },
      };
    },
  });
  const ctx = /** @type {import('#git/routes.mjs').GitRouteContext} */ (
    /** @type {unknown} */ ({
      services: fixture.services,
      clock: { now: () => NOW },
      host: { fetch: host.fetch, now: () => NOW },
    })
  );
  const owner = {
    key: 'owner-session',
    actor: 'owner',
    web: true,
    receipt: {
      kind: 'gitea',
      version: TERMS.gitea.version,
      challengeId: 'test',
      via: /** @type {const} */ ('web'),
      person: 'owner',
      personId: null,
      termsAccepted: /** @type {const} */ (true),
    },
  };
  const flow = await startBrowserOAuth(
    ctx,
    {
      baseUrl,
      label: 'forge',
      clientId: 'client',
      isDefault: false,
      selection: { profile: 'read' },
    },
    owner
  );
  const url = new URL(flow.url);
  assert.equal(url.searchParams.get('scope'), 'read:user read:organization');
  challenge = url.searchParams.get('code_challenge') ?? '';
  const callback = new URL(url.searchParams.get('redirect_uri') ?? '');
  callback.searchParams.set('state', url.searchParams.get('state') ?? '');
  callback.searchParams.set('code', 'provider-code');
  callback.searchParams.set('error_description', 'provider-private-detail');
  let logs = '';
  await using app = Fastify({
    loggerInstance: /** @type {import('fastify').FastifyBaseLogger} */ (
      createLogger({
        level: 'debug',
        destination: {
          write(line) {
            logs += line;
          },
        },
      })
    ),
    disableRequestLogging: true,
  });
  registerRequestHooks(app, fixture.services);
  await registerWebRoutes(app);
  const redirect = await app.inject(callback.pathname + callback.search);
  assert.equal(redirect.statusCode, 302);
  assert.equal(redirect.headers['cache-control'], 'no-store');
  const hashRoute = redirect.headers.location;
  assert.equal(typeof hashRoute, 'string');
  assert.match(String(hashRoute), /^\/#\/integrations\/git\?/);
  const query = new URLSearchParams(String(hashRoute).split('?')[1]);
  assert.deepEqual([...query.keys()], ['state', 'code']);
  assert.match(logs, /integrations\/git/);
  assert.doesNotMatch(logs, /provider-code|vgw_|provider-private-detail/);
  const returned = {
    state: query.get('state') ?? '',
    code: query.get('code') ?? '',
  };
  await assert.rejects(
    () => finishBrowserOAuth(ctx, returned, { ...owner, key: 'other-session' }),
    { code: 'E_NOT_FOUND' }
  );
  const account = await finishBrowserOAuth(ctx, returned, owner);
  assert.equal(account.connection?.inspection.login, 'release-bot');
  assert.equal(account.expiresAt, NOW + 3600000);
  assert.ok(!JSON.stringify(account.connection).includes('access-value'));
  await assert.rejects(() => finishBrowserOAuth(ctx, returned, owner), {
    code: 'E_NOT_FOUND',
  });
};

describe('git host app authorization', () => {
  it('uses a bound, single-use Gitea callback on the cloud host', async () => {
    await browserRoundTrip('https://gitea.com');
  });

  it('supports a self-hosted Gitea OAuth app below an installation path', async () => {
    await browserRoundTrip('https://forge.example.test:8443/git');
  });

  it('inspects the permissions approved for GitHub App installations', async () => {
    await using fixture = await createTestServices();
    const baseUrl = 'https://github.example.test';
    const target = targetOf({ kind: 'github', baseUrl });
    const { privateKey } = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    });
    const fake = createFakeHost({
      [`GET ${target.apiUrl}/app`]: { body: { slug: 'vespiary' } },
      [`GET ${target.apiUrl}/app/installations`]: {
        body: [
          {
            permissions: { contents: 'write', pull_requests: 'write' },
            account: { type: 'Organization', id: 1 },
          },
          {
            permissions: { contents: 'read', pull_requests: 'write' },
            account: { type: 'Organization', id: 2 },
          },
        ],
      },
    });
    const account = await createManagedAccount(
      {
        services: fixture.services,
        host: { fetch: fake.fetch, now: () => NOW },
      },
      {
        label: 'app',
        host: target.host,
        hostType: 'github',
        method: 'github-app',
        generate: false,
        isDefault: false,
        appId: '1234',
        secret: privateKey,
        permissions: {
          baseUrl,
          auth: 'app',
          selection: { code: 'write', pulls: 'write' },
        },
      }
    );
    assert.equal(account.connection?.inspection.organizations, 2);
    assert.deepEqual(account.connection?.needs, { code: 'write' });
    assert.deepEqual(
      account.connection?.inspection.grants.map(grant => grant.status),
      ['missing', 'granted']
    );
  });
});
