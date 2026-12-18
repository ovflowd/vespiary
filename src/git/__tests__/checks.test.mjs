import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { checkProfile, testAccount } from '#git/checks.mjs';
import { EXPIRY_WARNING_MS } from '#git/constants.mjs';
import { doctorChecks } from '#git/doctor.mjs';
import { jobTools } from '#git/job-tools.mjs';
import { createFakeHost } from '#test/fake-git-host.mjs';
import { createTestServices } from '#test/services.mjs';

const NOW = Date.parse('2026-12-17T12:00:00Z');
const KEY =
  'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOsQWzXhKpH/2u1ZwxsVuEGKAB3epAsGI7y8VsOQxlUI me';

/**
 * Check dependencies over a fake host.
 *
 * @param {Awaited<ReturnType<typeof createTestServices>>} t - The services
 * @param {ReturnType<typeof createFakeHost>} host - The fake host
 * @returns {import('#git/checks.mjs').CheckDeps} The dependencies
 */
const depsOf = (t, host) => ({
  services: t.services,
  host: { fetch: host.fetch, now: () => NOW },
  home: t.paths.home,
});

describe('git account tests', () => {
  it('reports who a token is, its expiry, and the permissions it lacks per repository', async () => {
    await using t = await createTestServices();
    await t.services.projects.create({
      name: 'web',
      sourceKind: 'git',
      source: 'https://github.com/acme/web',
    });
    await t.services.projects.create({
      name: 'api',
      sourceKind: 'git',
      source: 'https://github.com/acme/api.git',
    });
    const host = createFakeHost({
      'GET https://api.github.com/user': {
        body: { login: 'octo', id: 1 },
        headers: {
          'github-authentication-token-expiration': '2026-12-20 08:00:00 UTC',
        },
      },
      'GET https://api.github.com/repos/acme/web': {
        body: { permissions: { push: true } },
      },
      'GET https://api.github.com/repos/acme/api': {
        body: { permissions: { push: false } },
      },
    });
    await t.services.git.createAccount({
      label: 'pat',
      host: 'github.com',
      hostType: 'github',
      method: 'token',
      secret: 'github_pat_x',
      isDefault: true,
    });
    const check = await testAccount(depsOf(t, host), 'pat');
    assert.equal(check.status, 'fail');
    assert.equal(check.login, 'octo');
    assert.deepEqual(
      check.repos?.map(repo => [repo.repo, repo.ok]),
      [
        ['acme/api', false],
        ['acme/web', true],
      ]
    );
    assert.match(check.missing?.join() ?? '', /Contents read and write/);
    assert.match(
      check.detail,
      /1\/2 repositories reachable.*expires 2026-12-20/
    );
    assert.equal(host.calls[0]?.headers.authorization, 'Bearer github_pat_x');
    const stored = await t.services.git.getAccount('pat');
    assert.equal(stored.expiresAt, Date.parse('2026-12-20T08:00:00Z'));
    assert.equal(stored.lastCheck?.status, 'fail');
  });

  it('reports a credential the host refuses, with what it needs', async () => {
    await using t = await createTestServices();
    const host = createFakeHost({
      'GET https://gitlab.example.com/api/v4/user': {
        status: 401,
        body: { message: '401 Unauthorized' },
      },
    });
    await t.services.git.createAccount({
      label: 'lab',
      host: 'gitlab.example.com',
      hostType: 'gitlab',
      method: 'token',
      secret: 'x',
    });
    const check = await testAccount(depsOf(t, host), 'lab');
    assert.equal(check.status, 'fail');
    assert.match(check.detail, /401/);
    assert.match(check.missing?.join() ?? '', /write_repository/);
  });

  it("reads a GitLab sign-in's scopes from its token info, so glab follows them", async () => {
    await using t = await createTestServices();
    const host = createFakeHost({
      'GET https://gitlab.com/api/v4/user': {
        body: { username: 'octo', id: 7 },
      },
      'GET https://gitlab.com/oauth/token/info': {
        body: { scope: ['read_user', 'write_repository'], expires_in: 7200 },
      },
    });
    await t.services.git.createAccount({
      label: 'signin',
      host: 'gitlab.com',
      hostType: 'gitlab',
      method: 'oauth',
      clientId: 'c',
      secret: JSON.stringify({
        accessToken: 'gloas-x',
        refreshToken: null,
        clientSecret: null,
      }),
    });
    const untested = await t.services.git.getAccount('signin');
    assert.equal(jobTools(untested).fix, 'test');
    const check = await testAccount(depsOf(t, host), 'signin');
    assert.deepEqual(check.scopes, ['read_user', 'write_repository']);
    assert.equal(
      host.calls.find(call => call.url.endsWith('/oauth/token/info'))?.headers
        .authorization,
      'Bearer gloas-x'
    );
    assert.ok(
      !host.calls.some(call => call.url.includes('personal_access_tokens')),
      'an OAuth token is no personal access token'
    );
    const tested = await t.services.git.getAccount('signin');
    assert.equal(jobTools(tested).cli, null);
    assert.match(jobTools(tested).reason ?? '', /without the api scope/);
  });

  it('warns about a token no project uses yet', async () => {
    await using t = await createTestServices();
    const host = createFakeHost({
      'GET https://gitea.example.com/api/v1/user': { body: { login: 'me' } },
    });
    await t.services.git.createAccount({
      label: 'tea',
      host: 'gitea.example.com',
      hostType: 'gitea',
      method: 'token',
      secret: 'x',
    });
    const check = await testAccount(depsOf(t, host), 'tea');
    assert.equal(check.status, 'warn');
    assert.equal(host.calls[0]?.headers.authorization, 'token x');
  });
});

describe('git profile checks', () => {
  it('finds an SSH signing key on the account, and says when it is missing', async () => {
    await using t = await createTestServices();
    let keys = [{ key: 'ssh-ed25519 AAAAother x' }];
    const host = createFakeHost({
      'GET https://api.github.com/user': { body: { login: 'octo', id: 1 } },
      'GET https://api.github.com/users/octo/ssh_signing_keys': () => ({
        body: keys,
      }),
      'GET https://api.github.com/users/octo/gpg_keys': { body: [] },
    });
    const account = await t.services.git.createAccount({
      label: 'pat',
      host: 'github.com',
      hostType: 'github',
      method: 'token',
      secret: 'x',
    });
    const meProfile = await t.services.git.createProfile({
      name: 'me',
      userName: 'Me',
      userEmail: 'me@example.com',
      signing: 'signer',
      publicKey: KEY,
      accountId: account.id,
    });
    const missing = await checkProfile(depsOf(t, host), meProfile.id);
    assert.equal(missing.status, 'fail');
    assert.match(missing.detail, /^key not on that account/);
    keys = [{ key: KEY.replace(' me', ' other comment') }];
    const found = await checkProfile(depsOf(t, host), meProfile.id);
    assert.equal(found.status, 'ok');
    assert.match(found.detail, /me@example.com must be a verified email/);
  });

  it('matches GPG key ids, refuses a localhost email and says without an account that the check is optional', async () => {
    await using t = await createTestServices();
    const host = createFakeHost({
      'GET https://api.github.com/users/octo/ssh_signing_keys': { body: [] },
      'GET https://api.github.com/users/octo/gpg_keys': {
        body: [{ key_id: 'AAAA', subkeys: [{ key_id: 'EFB07D0C08579088' }] }],
      },
    });
    const app = await t.services.git.createAccount({
      label: 'ssh',
      host: 'github.com',
      hostType: 'github',
      method: 'ssh',
      username: 'octo',
      secret: 'k',
    });
    const gpgProfile = await t.services.git.createProfile({
      name: 'gpg',
      userName: 'Me',
      userEmail: 'me@example.com',
      signing: 'gpg',
      secret: 'ARMORED',
      publicKey: 'PUBLIC',
      keyId: 'C9B501A35C38EC86F9BCB335EFB07D0C08579088',
      accountId: app.id,
    });
    const gpg = await checkProfile(depsOf(t, host), gpgProfile.id);
    assert.equal(gpg.status, 'ok', gpg.detail);

    await assert.rejects(
      t.services.git.createProfile({
        name: 'local',
        userName: 'V',
        userEmail: 'vespiary@localhost',
      }),
      { code: 'E_INVALID' }
    );

    const loneProfile = await t.services.git.createProfile({
      name: 'lone',
      userName: 'V',
      userEmail: 'v@example.com',
      signing: 'signer',
      publicKey: KEY,
    });
    const lone = await checkProfile(depsOf(t, host), loneProfile.id);
    assert.equal(lone.status, 'info');
    assert.match(lone.detail, /optional/);
  });
});

describe('git doctor checks', () => {
  it('reports identities, unchecked and uncheckable keys, expiring and expired tokens from stored state', async () => {
    await using t = await createTestServices();
    const { git } = t.services;
    const empty = await doctorChecks(t.services, NOW);
    assert.deepEqual(
      empty.map(check => [check.id, check.status]),
      [['git-identity', 'warn']]
    );
    await t.services.settings.update('executor', {
      gitUser: { email: 'v@example.com' },
    });
    const fallback = await doctorChecks(t.services, NOW);
    assert.equal(fallback[0]?.status, 'ok');

    await git.createProfile({
      name: 'plain',
      userName: 'V',
      userEmail: 'v@example.com',
    });
    await git.createProfile({
      name: 'signed',
      userName: 'V',
      userEmail: 'v@example.com',
      signing: 'signer',
      publicKey: KEY,
    });
    await git.createProfile({
      name: 'named',
      userName: 'V',
      userEmail: 'v@example.com',
      signing: 'signer',
      publicKey: KEY,
      githubUser: 'octo',
    });
    const base = /** @type {const} */ ({
      host: 'github.com',
      hostType: 'github',
      method: 'token',
      secret: 'x',
    });
    await git.createAccount({ ...base, label: 'expired', expiresAt: NOW - 1 });
    await git.createAccount({
      ...base,
      label: 'soon',
      expiresAt: NOW + EXPIRY_WARNING_MS / 2,
    });
    const fresh = await git.createAccount({ ...base, label: 'fresh' });
    await git.createAccount({ ...base, label: 'untested' });
    await git.recordAccountCheck(fresh.id, {
      check: { status: 'ok', at: NOW, detail: 'as octo' },
    });
    const checks = await doctorChecks(t.services, NOW);
    const byLabel = Object.fromEntries(
      checks.map(check => [check.label, check.status])
    );
    assert.deepEqual(byLabel, {
      'git identity': 'ok',
      'git profile named': 'warn',
      'git profile plain': 'ok',
      'git profile signed': 'info',
      'git account expired': 'fail',
      'git account fresh': 'ok',
      'git account soon': 'warn',
      'git account untested': 'warn',
    });
  });
});
