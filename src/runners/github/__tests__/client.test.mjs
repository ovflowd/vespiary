import assert from 'node:assert/strict';
import { createVerify, generateKeyPairSync } from 'node:crypto';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { startFakeGithub } from '#test/fake-github.mjs';

import { appJwt, createGithubClient, rateLimitWait } from '../client.mjs';
import {
  checkCredential,
  optionWarnings,
  parseCredential,
  parseScope,
} from '../options.mjs';
import { checkScope, deleteRunner, listRunners } from '../registrar.mjs';

const NOW = Date.UTC(2026, 11, 17);

/**
 * An answer as the client sees one.
 *
 * @param {number} status - The status
 * @param {Record<string, string>} [headers] - Headers
 * @param {unknown} [body] - Body
 * @returns {any} The answer
 */
const answer = (status, headers = {}, body = {}) => ({
  status,
  headers: new Headers(headers),
  body,
});

describe('GitHub client', () => {
  /** @type {Awaited<ReturnType<typeof startFakeGithub>>} */
  let fake;

  beforeEach(async () => {
    fake = await startFakeGithub();
  });

  afterEach(async () => {
    await fake.close();
  });

  it('waits as GitHub says on a rate limit: retry-after, then the reset, else a minute', () => {
    assert.equal(
      rateLimitWait(answer(429, { 'retry-after': '30' }), NOW),
      30_000
    );
    assert.equal(
      rateLimitWait(
        answer(403, {
          'x-ratelimit-remaining': '0',
          'x-ratelimit-reset': String(NOW / 1000 + 90),
        }),
        NOW
      ),
      90_000
    );
    assert.equal(
      rateLimitWait(
        answer(
          403,
          {},
          { message: 'You have exceeded a secondary rate limit' }
        ),
        NOW
      ),
      60_000
    );
    assert.equal(
      rateLimitWait(answer(403, {}, { message: 'Forbidden' }), NOW),
      null
    );
  });

  it('signs a GitHub App JWT that verifies with the public key', () => {
    const { privateKey, publicKey } = generateKeyPairSync('rsa', {
      modulusLength: 2048,
    });
    const pem = privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();
    const jwt = appJwt({ appId: 123, privateKey: pem }, NOW);
    const [header = '', payload = '', signature = ''] = jwt.split('.');
    const verifier = createVerify('RSA-SHA256');

    verifier.update(`${header}.${payload}`);
    assert.ok(verifier.verify(publicKey, signature, 'base64url'));
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString());
    assert.equal(claims.iss, '123');
    assert.ok(claims.exp - claims.iat <= 600);
  });

  it('looks the App installation up for the scope and reuses its token', async () => {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const pem = privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();
    const scope = parseScope('org:acme');
    const client = createGithubClient(
      { fetch, apiUrl: fake.url, now: () => Date.now() },
      { type: 'app', appId: 1, privateKey: pem },
      scope
    );

    await listRunners(client, scope, { prefix: 'vsp-' });
    await listRunners(client, scope, { prefix: 'vsp-' });
    assert.equal(fake.count(/GET \/orgs\/acme\/installation/), 1);
    assert.equal(
      fake.count(/POST \/app\/installations\/4242\/access_tokens/),
      1
    );
    const listed = fake.calls.filter(call =>
      call.path.includes('/actions/runners')
    );
    assert.ok(
      listed.every(call => call.auth === 'Bearer ghs_fakeinstallationtoken1')
    );
  });

  it('names the missing permission and keeps the credential out of errors', async () => {
    const scope = parseScope('org:acme');
    const token = 'opaqueRunnerSecret';
    const client = createGithubClient(
      { fetch, apiUrl: fake.url, now: () => NOW },
      { type: 'token', token },
      scope
    );

    fake.force({
      match: /runner-groups/,
      status: 404,
      body: { message: `Not Found ${token} Bearer ${token}` },
      headers: {
        'x-accepted-github-permissions': `read ${token} glpat-leaked`,
      },
    });
    await assert.rejects(
      checkScope(client, scope, {
        group: 'Default',
        allowPublic: false,
        allowInternal: false,
      }),
      error => {
        assert.match(
          String(error),
          /missing permission "Self-hosted runners: read" \(organization\)/
        );
        assert.doesNotMatch(String(error), /opaqueRunnerSecret|leaked/);
        return true;
      }
    );

    fake.force({
      match: /runners/,
      status: 401,
      body: { message: 'Bad credentials' },
    });
    await assert.rejects(
      listRunners(client, scope, { prefix: 'vsp-' }),
      /wrong, expired or revoked/
    );
  });

  it('reads every page of a long runner list, without an ETag', async () => {
    const scope = parseScope('org:acme');
    const client = createGithubClient(
      { fetch, apiUrl: fake.url, now: () => NOW },
      { type: 'token', token: 'github_pat_11TOKENTOKENTOKEN000000000000000' },
      scope
    );
    for (let id = 1; id <= 250; id += 1) {
      fake.runners.set(id, {
        id,
        name: id > 240 ? `vsp-a-${id}` : `other-${id}`,
        status: 'online',
        busy: false,
        labels: [],
        scope: '/orgs/acme',
      });
    }

    const listed = await listRunners(client, scope, { prefix: 'vsp-' });
    assert.equal(listed?.runners.length, 10);
    assert.equal(listed?.truncated, false);
    // Page 1's ETag would miss a change on page 3.
    assert.equal(listed?.etag, null);
    assert.equal(fake.count(/GET \/orgs\/acme\/actions\/runners/), 3);
  });

  it('reads the runner list once more only when it changed, and maps deletes', async () => {
    const scope = parseScope('repo:acme/api');
    const client = createGithubClient(
      { fetch, apiUrl: fake.url, now: () => NOW },
      { type: 'token', token: 'github_pat_11TOKENTOKENTOKEN000000000000000' },
      scope
    );
    fake.runners.set(9, {
      id: 9,
      name: 'vsp-a-1',
      status: 'online',
      busy: true,
      labels: [{ name: 'x' }],
      scope: '/repos/acme/api',
    });

    const first = await listRunners(client, scope, { prefix: 'vsp-' });
    assert.equal(first?.runners[0]?.labels[0], 'x');
    const second = await listRunners(client, scope, {
      prefix: 'vsp-',
      etag: first?.etag,
    });
    assert.equal(second, null);

    const got1 = await deleteRunner(client, scope, 9);
    assert.equal(got1, 'busy');
    fake.runners.set(9, {
      id: 9,
      name: 'vsp-a-1',
      status: 'online',
      busy: false,
      labels: [],
      scope: '/repos/acme/api',
    });
    const got2 = await deleteRunner(client, scope, 9);
    assert.equal(got2, 'deleted');
    const got3 = await deleteRunner(client, scope, 9);
    assert.equal(got3, 'gone');
  });

  it('refuses internal repositories unless allowed, and warns about fork pull requests', async () => {
    const scope = parseScope('repo:acme/api');
    const client = createGithubClient(
      { fetch, apiUrl: fake.url, now: () => NOW },
      { type: 'token', token: 'github_pat_11TOKENTOKENTOKEN000000000000000' },
      scope
    );
    fake.repos['acme/api'] = { private: true, visibility: 'internal' };
    fake.forkPrs = true;
    const options = {
      group: 'Default',
      allowPublic: false,
      allowInternal: false,
    };

    const refused = await checkScope(client, scope, options);
    assert.equal(refused.allowed, false);
    assert.match(String(refused.reason), /internal/);
    assert.match(refused.warnings[0] ?? '', /fork pull requests/);

    const allowed = await checkScope(client, scope, {
      ...options,
      allowInternal: true,
    });
    assert.equal(allowed.allowed, true);
  });
});

describe('GitHub runner options', () => {
  it('parses scopes and refuses anything else', () => {
    assert.deepEqual(parseScope('org:acme'), {
      kind: 'org',
      owner: 'acme',
      repo: null,
      base: '/orgs/acme',
    });
    assert.equal(parseScope('repo:acme/api.js').base, '/repos/acme/api.js');
    for (const bad of ['acme', 'org:', 'repo:acme', 'org:../x', 'repo:a/b/c']) {
      assert.throws(() => parseScope(bad), /org:<org> or repo/, bad);
    }
  });

  it('reads App and token credentials without quoting them, and refuses classic tokens unless allowed', () => {
    assert.equal(
      parseCredential('github_pat_11AAAAAAAAAAAAAAAAAAAAAAAAAA').type,
      'token'
    );
    assert.throws(
      () => parseCredential('{"type":"app","appId":1,"privateKey":"nope"}'),
      error => {
        assert.equal(String(error).includes('nope'), false);
        return true;
      }
    );
    assert.throws(() => parseCredential('{not json'), /not valid JSON/);
    const classic = parseCredential('ghp_AAAAAAAAAAAAAAAAAAAAAAAAAAAA');
    assert.throws(
      () => checkCredential(classic, { allowClassicToken: false }),
      /classic/
    );
    checkCredential(classic, { allowClassicToken: true });
    assert.throws(
      () =>
        checkCredential(parseCredential('gho_AAAAAAAAAAAAAAAAAAAAAAAAAAAA'), {
          allowClassicToken: false,
        }),
      /classic/
    );
    checkCredential(
      parseCredential('github_pat_11AAAAAAAAAAAAAAAAAAAAAAAAAAAA'),
      { allowClassicToken: false }
    );
  });

  it('warns about what the options loosen', () => {
    const warnings = optionWarnings(
      /** @type {any} */ ({
        persistent: true,
        allowPublic: true,
        allowInternal: false,
        allowClassicToken: false,
      })
    );
    assert.equal(warnings.length, 2);
    assert.match(warnings[0] ?? '', /persistent/);
  });
});
