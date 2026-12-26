/** @import { Project } from '#services/models.d.ts' */

import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { scrubRecord, scrubText } from '#core/scrub.mjs';
import { checkProfile, testAccount } from '#git/checks.mjs';
import { EXPIRY_WARNING_MS } from '#git/constants.mjs';
import { doctorChecks } from '#git/doctor.mjs';
import { hostError, hostRequest } from '#git/http.mjs';
import { jobTools } from '#git/job-tools.mjs';
import { createFakeHost } from '#test/fake-git-host.mjs';
import { createTestServices } from '#test/services.mjs';

/** @import { CheckDeps } from '#git/checks.mjs' */

const NOW = Date.parse('2026-12-17T12:00:00Z');
const KEY =
  'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOsQWzXhKpH/2u1ZwxsVuEGKAB3epAsGI7y8VsOQxlUI me';

/**
 * Check dependencies over a fake host.
 *
 * @param {Awaited<ReturnType<typeof createTestServices>>} t - The services
 * @param {ReturnType<typeof createFakeHost>} host - The fake host
 * @returns {CheckDeps} The dependencies
 */
const depsOf = (t, host) => ({
  services: t.services,
  host: { fetch: host.fetch, now: () => NOW },
  home: t.paths.home,
});

describe('git account tests', () => {
  it('masks reversible credentials in stored checks and doctor output', async () => {
    await using t = await createTestServices();
    const secret = 'fakeRefresh+abc/def=';
    const account = await t.services.git.createAccount({
      label: 'lab',
      host: 'gitlab.com',
      hostType: 'gitlab',
      method: 'token',
      secret,
    });
    const bytes = Buffer.from(secret);
    const basic = Buffer.from(`git:${secret}`).toString('base64');
    for (const encoded of [
      basic,
      'fakeRef\nresh+abc/def=',
      'fakeRef\r\n  resh+abc/def=',
      'fakeRefresh+abc\\/def=',
      'fakeRefresh\\u002Babc/def=',
      bytes.toString('hex').replaceAll('b', 'B'),
      'fakeRefresh%252babc%252fdef%253d',
      'fakeRefresh%2babc/def%3d',
      '%2566akeRefresh%25252Babc/def%3d',
      bytes.toString('base64'),
      bytes.toString('base64url'),
      bytes.toString('hex'),
      bytes.toString('hex').toUpperCase(),
    ]) {
      await t.services.git.recordAccountCheck(account.id, {
        check: { status: 'fail', at: NOW, detail: `before ${encoded} after` },
      });
      const row = await t.store.get('SELECT last_check FROM git_accounts');
      const doctor = await doctorChecks(t.services, NOW);
      const detail = JSON.parse(row?.last_check).detail;
      if (encoded === basic) {
        assert.match(detail, /redacted/);
        assert.ok(!detail.includes(basic));
      } else {
        assert.equal(detail, 'before [redacted] after');
      }
      assert.ok(!JSON.stringify(doctor).includes(encoded));
    }
  });

  it('maps UTF-8 bytes beside malformed escapes and masks both base64 alphabets', () => {
    const secret = 'fake😃?/+';
    const base64 = Buffer.from(secret).toString('base64');
    const url = base64.replaceAll('+', '-').replaceAll('/', '_');
    for (const value of [
      'fake%f0%9F%98%83?/%2b',
      base64,
      url,
      base64.replace(/=+$/, ''),
      url.replace(/=+$/, ''),
    ]) {
      assert.equal(
        scrubText(`ø%zz${value}!`, Infinity, secret),
        'ø%zz[redacted]!'
      );
    }
  });

  it('masks Accounts representations and preserves surrounding text', () => {
    const secret = 'fake+/key\nsecond';
    const bytes = Buffer.from(secret);
    for (const value of [
      secret,
      JSON.stringify(secret).slice(1, -1),
      encodeURIComponent(secret),
      bytes.toString('base64'),
      bytes.toString('base64url'),
      bytes.toString('hex'),
    ]) {
      assert.equal(
        scrubText(`echo: ${value}`, Infinity, secret),
        'echo: [redacted]'
      );
    }
  });

  it('masks PuTTY blocks through the MAC, including truncated keys', () => {
    const key =
      'PuTTY-User-Key-File-3: ssh-rsa\r\nPrivate-Lines: 1\r\nfakePrivate';
    assert.equal(
      scrubText(`${key}\r\nPrivate-MAC: fakeMac\r\nafter`),
      '[redacted]\r\nafter'
    );
    assert.equal(scrubText(key), '[redacted]');
  });

  it('checks GitLab grants beyond the stored scope limit', async () => {
    await using t = await createTestServices();
    const host = createFakeHost({
      'GET https://gitlab.com/api/v4/user': {
        body: { username: 'tester', id: 1 },
      },
      'GET https://gitlab.com/api/v4/personal_access_tokens/self': {
        body: { scopes: [...Array(256).fill('read_api'), 'api'] },
      },
    });
    await t.services.git.createAccount({
      label: 'lab',
      host: 'gitlab.com',
      hostType: 'gitlab',
      method: 'token',
      secret: 'fakeCredential',
    });
    const check = await testAccount(depsOf(t, host), 'lab');
    assert.deepEqual(check.missing, []);
    assert.equal(check.scopes?.at(-1), '[1 more]');
    const saved = await t.services.git.getAccount('lab');
    assert.equal(jobTools(saved).cli, 'glab');
  });

  it('discards opaque identities from successful legacy checks', async () => {
    await using t = await createTestServices();
    const secret = 'opaqueSuccessToken';
    const git = t.services.git;
    const account = await git.createAccount({
      label: 'lab',
      host: 'gitlab.com',
      hostType: 'gitlab',
      method: 'token',
      secret,
    });
    for (const version of [undefined, 0]) {
      await t.store.run('UPDATE git_accounts SET last_check = ?', [
        JSON.stringify({
          version,
          status: 'ok',
          at: NOW,
          detail: secret,
          login: 'obsolete',
          scopes: [secret],
        }),
      ]);
      const { lastCheck } = await git.getAccount('lab');
      const doctor = await doctorChecks(t.services, NOW);
      assert.doesNotMatch(
        JSON.stringify([lastCheck, doctor]),
        /opaqueSuccessToken|obsolete/
      );
      assert.deepEqual(lastCheck, {
        status: 'ok',
        at: NOW,
        detail: 're-run check',
      });
    }
    await git.recordAccountCheck(account.id, {
      check: { status: 'ok', at: NOW, detail: secret },
    });
    const stored = await git.getAccount('lab');
    assert.equal(stored.lastCheck?.detail, '[redacted]');
    const row = await t.store.get('SELECT last_check FROM git_accounts');
    assert.doesNotMatch(JSON.stringify(row), /opaqueSuccessToken/);
    await t.store.run('UPDATE git_accounts SET last_check = ?', [
      JSON.stringify({
        version: 1,
        status: 'ok',
        at: NOW,
        detail: secret,
        login: secret,
      }),
    ]);
    const current = await git.getAccount('lab');
    const doctor = await doctorChecks(t.services, NOW);
    assert.doesNotMatch(
      JSON.stringify([current, doctor]),
      /opaqueSuccessToken/
    );
  });

  it('masks mixed-case percent escapes in host errors', async () => {
    const response = await hostRequest(
      async () =>
        Response.json(
          { message: 'fakeRefresh%2babc%2Fdef%3d' },
          { status: 400 }
        ),
      'https://gitlab.com/oauth/token',
      { form: { refresh_token: 'fakeRefresh+abc/def=' } }
    );
    assert.equal(hostError(response), 'HTTP 400: [redacted]');
    assert.equal(response.body.message, '[redacted]');
  });

  it('preserves ordinary token diagnostics and bounds nested records', () => {
    for (const text of [
      'token rejected by server',
      'token validation failed',
    ]) {
      assert.equal(scrubText(text), text);
    }
    let value = /** @type {unknown} */ ('secret');
    for (let i = 0; i < 4000; i++) {
      value = [value];
    }
    assert.match(JSON.stringify(scrubRecord(value)), /truncated/);
  });

  it('scrubs legacy checks including nested repository details on every read', async () => {
    await using t = await createTestServices();
    const { git } = t.services;
    await git.createAccount({
      label: 'lab',
      host: 'gitlab.com',
      hostType: 'gitlab',
      method: 'token',
      secret: 'fake',
    });
    const created = await git.createProfile({
      name: 'plain',
      userName: 'V',
      userEmail: 'v@example.com',
    });
    const legacy = JSON.stringify({
      status: 'fail',
      at: NOW,
      detail: 'PRIVATE-TOKEN: opaqueLegacy',
      repos: [{ detail: 'token lettersOnlySecret' }],
    });
    await t.store.run('UPDATE git_accounts SET last_check = ?', [legacy]);
    await t.store.run('UPDATE git_profiles SET last_check = ?', [legacy]);
    const account = await git.getAccount('lab');
    const profile = await git.getProfile(created.id);
    const doctor = await doctorChecks(t.services, NOW);
    const records = [account, profile, doctor];
    assert.doesNotMatch(
      JSON.stringify(records),
      /opaqueLegacy|lettersOnlySecret/
    );
  });

  it('rejects a host login that echoes the credential', async () => {
    await using t = await createTestServices();
    const secret = 'opaqueSuccessToken';
    const host = createFakeHost({
      'GET https://api.github.com/user': { body: { login: secret, id: 1 } },
    });
    await t.services.git.createAccount({
      label: 'pat',
      host: 'github.com',
      hostType: 'github',
      method: 'token',
      secret,
    });
    const check = await testAccount(depsOf(t, host), 'pat');
    assert.equal(check.status, 'fail');
    assert.doesNotMatch(JSON.stringify(check), /opaqueSuccessToken/);
  });

  it('rejects credentials echoed as successful host metadata', async () => {
    await using t = await createTestServices();
    const secret = 'opaqueSuccessToken';
    const host = createFakeHost({
      'GET https://gitlab.com/api/v4/user': {
        body: { username: 'tester', id: 1 },
      },
      'GET https://gitlab.com/api/v4/personal_access_tokens/self': {
        body: {
          scopes: [
            'api',
            secret,
            { bad: secret },
            ...Array(255).fill('read_api'),
          ],
        },
      },
    });
    await t.services.git.createAccount({
      label: 'lab',
      host: 'gitlab.com',
      hostType: 'gitlab',
      method: 'token',
      secret,
    });
    const check = await testAccount(depsOf(t, host), 'lab');
    assert.equal(check.status, 'fail');
    assert.ok(check.scopes?.includes('api'));
    assert.equal(check.scopes?.at(-1), '[2 more]');
    const stored = await t.store.get('SELECT last_check FROM git_accounts');
    assert.doesNotMatch(JSON.stringify([check, stored]), /opaqueSuccessToken/);
  });

  it('masks serialized OAuth secrets in host errors', async () => {
    const refresh_token = 'fake+secret /?&';
    const form = { refresh_token };
    const echoed = new URLSearchParams(form).toString().split('=')[1];
    const response = await hostRequest(
      async () => Response.json({ error_description: echoed }, { status: 400 }),
      'https://gitlab.com/oauth/token',
      { form, method: 'POST' }
    );
    assert.equal(response.body.error_description, '[redacted]');
  });

  it(
    'scrubs raw Git stderr before storing a repository probe',
    { skip: process.platform === 'win32' },
    async () => {
      await using t = await createTestServices();
      await t.services.projects.create({
        name: 'demo',
        sourceKind: 'git',
        source: 'https://example.org/org/repo.git',
      });
      await t.services.git.createAccount({
        label: 'generic',
        host: 'example.org',
        hostType: 'generic',
        method: 'token',
        username: 'test',
        secret: 'test',
        isDefault: true,
      });
      const deps = depsOf(t, createFakeHost({}));
      const git = join(t.paths.home, 'fake-git');
      await writeFile(
        git,
        "#!/bin/sh\necho 'fatal: https://user:hide_this@example.org/org/repo token=hide_this' >&2\nexit 1\n",
        { mode: 0o700 }
      );
      deps.host.git = git;
      const check = await testAccount(deps, 'generic');
      const stored = await t.services.git.getAccount('generic');
      assert.match(check.repos?.[0]?.detail ?? '', /fatal/);
      assert.doesNotMatch(
        JSON.stringify([check, stored.lastCheck]),
        /hide_this/
      );
    }
  );

  it('says why SSH turned git ls-remote away', async () => {
    await using t = await createTestServices();
    await t.services.projects.create({
      name: 'demo',
      sourceKind: 'git',
      source: 'https://example.org/org/repo.git',
    });
    await t.services.git.createAccount({
      label: 'generic',
      host: 'example.org',
      hostType: 'generic',
      method: 'token',
      username: 'test',
      secret: 'test',
      isDefault: true,
    });
    const deps = depsOf(t, createFakeHost({}));
    const git = join(t.paths.home, 'fake-git');
    await writeFile(
      git,
      "#!/bin/sh\necho 'Host key verification failed.' >&2\necho 'fatal: Could not read from remote repository.' >&2\nexit 128\n",
      { mode: 0o700 }
    );
    deps.host.git = git;
    const check = await testAccount(deps, 'generic');
    assert.match(
      check.repos?.[0]?.detail ?? '',
      /^fatal: Could not read.*host key verification failed\.$/
    );
  });

  it('takes no settings from the repository the daemon was started in', async () => {
    await using t = await createTestServices();
    await t.services.projects.create({
      name: 'demo',
      sourceKind: 'git',
      source: 'https://example.org/org/repo.git',
    });
    await t.services.git.createAccount({
      label: 'generic',
      host: 'example.org',
      hostType: 'generic',
      method: 'token',
      username: 'test',
      secret: 'test',
      isDefault: true,
    });
    const deps = depsOf(t, createFakeHost({}));
    const git = join(t.paths.home, 'fake-git');
    // The tests run in Vespiary's own repository.
    await writeFile(git, '#!/bin/sh\n! git config --local --list\n', {
      mode: 0o700,
    });
    deps.host.git = git;
    const check = await testAccount(deps, 'generic');
    assert.equal(check.repos?.[0]?.ok, true);
  });

  it('scrubs thrown account diagnostics before storage and display', async () => {
    await using t = await createTestServices();
    await t.services.git.createAccount({
      label: 'broken',
      host: 'github.com',
      hostType: 'github',
      method: 'token',
      secret: 'test',
    });
    const deps = depsOf(t, createFakeHost({}));
    deps.host.fetch = async () => {
      throw new Error(
        'https://user:hide_this@host.invalid/repo token=hide_this'
      );
    };
    const check = await testAccount(deps, 'broken');
    assert.equal(check.status, 'fail');
    const stored = await t.services.git.getAccount('broken');
    assert.doesNotMatch(JSON.stringify([check, stored.lastCheck]), /hide_this/);
  });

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
          'x-oauth-scopes': 'repo, Bearer github_pat_x',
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
    assert.doesNotMatch(
      JSON.stringify([check, stored.lastCheck]),
      /github_pat_x/
    );
  });

  it('reports a credential the host refuses, with what it needs', async () => {
    await using t = await createTestServices();
    const host = createFakeHost({
      'GET https://gitlab.example.com/api/v4/user': ({ headers }) => ({
        status: 401,
        headers: { 'x-oauth-scopes': String(headers.authorization) },
        body: {
          message: `401 Unauthorized: ${headers.authorization} ${'a'.repeat(142)} opaqueSecretValue1234567890 ${'b'.repeat(500)}`,
        },
      }),
    });
    await t.services.git.createAccount({
      label: 'lab',
      host: 'gitlab.example.com',
      hostType: 'gitlab',
      method: 'token',
      secret: 'opaqueSecretValue1234567890',
    });
    const check = await testAccount(depsOf(t, host), 'lab');
    const stored = await t.services.git.getAccount('lab');
    const doctor = await doctorChecks(t.services, NOW);
    assert.ok(check.detail.length <= 300);
    assert.match(check.detail, /redacted/);
    assert.doesNotMatch(
      JSON.stringify([check, stored.lastCheck, doctor]),
      /opaqueSecret/
    );
    assert.equal(check.status, 'fail');
    assert.match(check.detail, /401/);
    assert.match(check.missing?.join() ?? '', /write_repository/);
  });

  it("reads a GitLab sign-in's scopes from its token info, so glab follows them", async () => {
    await using t = await createTestServices();
    const project = await t.services.projects.create({
      name: 'web',
      sourceKind: 'git',
      source: 'https://gitlab.com/acme/web.git',
    });
    const host = createFakeHost({
      'GET https://gitlab.com/api/v4/projects/acme%2Fweb': {
        body: { permissions: { project_access: { access_level: 40 } } },
      },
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
    await t.services.git.setMapping(project.id, {
      accountId: untested.id,
      tools: true,
    });
    const check = await testAccount(depsOf(t, host), 'signin');
    assert.equal(check.status, 'ok', 'a sign-in that renews does not expire');
    assert.doesNotMatch(check.detail, /expires/);
    assert.deepEqual(check.missing, [], 'glab in jobs needs no scope any more');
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

  it('keeps the new expiry of a sign-in that the test renewed', async () => {
    await using t = await createTestServices();
    const host = createFakeHost({
      'POST https://github.com/login/oauth/access_token': {
        body: { access_token: 'new', refresh_token: 'r2', expires_in: 28_800 },
      },
      'GET https://api.github.com/user': { body: { login: 'octo', id: 1 } },
    });
    const { id } = await t.services.git.createAccount({
      label: 'app',
      host: 'github.com',
      hostType: 'github',
      method: 'oauth',
      clientId: 'c',
      expiresAt: NOW - 1,
      secret: JSON.stringify({
        accessToken: 'old',
        refreshToken: 'r1',
        clientSecret: 's',
      }),
    });
    await testAccount(depsOf(t, host), id);
    const { expiresAt } = await t.services.git.getAccount(id);
    assert.equal(expiresAt, NOW + 28_800_000);
  });

  it('never tests a new token at the API URL the account had before', async () => {
    await using t = await createTestServices();
    const host = createFakeHost({});
    const { git, projects } = t.services;
    const { id } = await git.createAccount({
      label: 'lab',
      host: 'gitlab.example.com',
      hostType: 'gitlab',
      method: 'token',
      secret: 'glpat-old',
    });
    const deps = depsOf(t, host);
    await testAccount(
      {
        ...deps,
        services: {
          ...t.services,
          projects: {
            ...projects,
            /**
             * Moves the account between reading it and reading its token.
             * @returns {Promise<Project[]>}
             */
            list: async () => {
              await git.updateAccount(id, {
                apiUrl: 'https://new.example.net/api/v4',
                secret: 'glpat-new',
              });
              return projects.list();
            },
          },
        },
      },
      id
    );
    assert.deepEqual(host.calls, []);
    const { lastCheck } = await git.getAccount(id);
    assert.equal(lastCheck, null, 'the new address is untested');
  });

  for (const [what, patch] of /** @type {const} */ ([
    [
      'API URL',
      { apiUrl: 'https://new.example.net/api/v4', secret: 'glpat-new' },
    ],
    ['username', { username: 'other' }],
  ])) {
    it(`drops the result of a test that ran while the ${what} changed`, async () => {
      await using t = await createTestServices();
      const { git } = t.services;
      const { id } = await git.createAccount({
        label: 'lab',
        host: 'gitlab.example.com',
        hostType: 'gitlab',
        method: 'token',
        secret: 'glpat-old',
      });
      const host = createFakeHost({
        'GET https://gitlab.example.com/api/v4/user': async () => {
          await git.updateAccount(id, patch);
          return { body: { username: 'bot' } };
        },
        'GET https://gitlab.example.com/api/v4/personal_access_tokens/self': {
          body: { scopes: ['api'], expires_at: '2027-01-01' },
        },
      });
      const check = await testAccount(depsOf(t, host), id);
      assert.equal(check.login, 'bot', 'who asked still sees the result');
      const account = await git.getAccount(id);
      assert.equal(account.lastCheck, null);
      assert.equal(account.expiresAt, null);
    });
  }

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
