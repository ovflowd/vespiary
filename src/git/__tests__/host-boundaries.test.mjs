import assert from 'node:assert/strict';
import { it } from 'node:test';

import { testAccount } from '#git/checks.mjs';
import { cliExpiry } from '#git/cli-tokens.mjs';
import { mintProjectToken } from '#git/minting.mjs';
import { prepareTransport } from '#git/transport.mjs';
import { createTestServices } from '#test/services.mjs';

const token = 'FakeSecret123';
for (const hostType of /** @type {const} */ (['github', 'gitlab'])) {
  const host = `${hostType}.com`;
  for (const field of ['identity', 'scope', 'repository']) {
    it(`keeps ${host} credential echoes in ${field} out of stored checks`, async () => {
      await using t = await createTestServices();
      const { services } = t;
      await services.projects.create({
        name: 'web',
        sourceKind: 'git',
        source: `https://${host}/acme/web`,
      });
      await services.git.createAccount({
        label: 'fake',
        hostType,
        host,
        method: 'token',
        secret: token,
        isDefault: true,
      });
      const login = field === 'identity' ? `pre${token}` : 'alice';
      const scope = field === 'scope' ? `read:${token}` : 'api';
      const check = await testAccount(
        {
          services,
          home: t.paths.home,
          host: {
            now: Date.now,
            fetch: async url => {
              if (url.endsWith('/user')) {
                return Response.json(
                  { login, username: login, id: 1 },
                  { headers: { 'x-oauth-scopes': scope } }
                );
              }
              if (url.endsWith('/self')) {
                return Response.json({ scopes: [scope] });
              }
              return Response.json(
                { message: `echo ${token}` },
                { status: 202 }
              );
            },
          },
        },
        'fake'
      );
      const stored = await services.git.getAccount('fake');
      assert.ok(!JSON.stringify([check, stored.lastCheck]).includes(token));
    });
  }
  it(`requires authenticated ${host} responses and refuses redirects`, async () => {
    const account = { hostType, host, apiUrl: null };
    for (const body of [
      '<html>',
      '{',
      '{}',
      '{"login":42,"expires_in":"5000"}',
      '{"login":"not valid","expires_in":true}',
    ]) {
      await assert.rejects(
        cliExpiry(
          { now: Date.now, fetch: async () => new Response(body) },
          account,
          token
        ),
        { code: 'E_UNAVAILABLE' }
      );
    }
    let redirect;
    await cliExpiry(
      {
        now: Date.now,
        fetch: async (_url, init) => {
          redirect = Reflect.get(init ?? {}, 'redirect');
          return Response.json({
            login: 'alice',
            resource_owner_id: 1,
            expires_in: 7200,
          });
        },
      },
      account,
      token
    );
    assert.equal(redirect, 'error');
  });
}

it('rejects reflected or malformed project tokens and invalid revocation ids', async () => {
  for (const body of [
    { token, id: 1 },
    { token: `pre${token}`, id: 1 },
    { token: {}, id: 1 },
    { token: 'bad token', id: 1 },
    { token: 'fake-job-token', id: '1' },
    { token: 'fake-job-token', id: 0 },
    { token: 'fake-job-token', id: 1.5 },
  ]) {
    await assert.rejects(
      mintProjectToken(
        {
          now: Date.now,
          fetch: async () => Response.json(body, { status: 201 }),
        },
        { token, apiUrl: 'https://gitlab.com/api/v4', path: 'a/b', name: 'job' }
      ),
      { code: 'E_INVALID' }
    );
  }
});

it('refuses an expired credential at transport preparation', async () => {
  await using t = await createTestServices();
  await assert.rejects(
    prepareTransport(t.paths.home, {
      kind: 'https',
      host: 'github.com',
      username: 'alice',
      password: token,
      expiresAt: Date.now() - 1,
    }),
    { code: 'E_UNAVAILABLE' }
  );
});
