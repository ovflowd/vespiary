import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { checkProfile } from '#git/checks.mjs';
import { KEY_CACHE_MS } from '#git/constants.mjs';
import { doctorChecks } from '#git/doctor.mjs';
import { noreplyOf } from '#git/key-check.mjs';
import { createKeyCache } from '#git/key-listing.mjs';
import { fromJson } from '#store/columns.mjs';
import { migrate } from '#store/migrate.mjs';
import { MIGRATIONS } from '#store/migrations/index.mjs';
import { createFakeHost } from '#test/fake-git-host.mjs';
import { createTestServices } from '#test/services.mjs';
import { createTestStore, DRIVERS } from '#test/stores.mjs';

/** @import { CheckDeps } from '#git/checks.mjs' */

const NOW = Date.parse('2026-12-18T12:00:00Z');
const KEY =
  'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOsQWzXhKpH/2u1ZwxsVuEGKAB3epAsGI7y8VsOQxlUI signer';
const OCTO_KEYS = 'GET https://api.github.com/users/octo/ssh_signing_keys';
const OCTO_ID = 'GET https://api.github.com/user/583231';

/**
 * Check dependencies over a fake GitHub, with a key cache and a clock the
 * test moves.
 *
 * @param {Awaited<ReturnType<typeof createTestServices>>} t - The services
 * @param {ReturnType<typeof createFakeHost>} host - The fake host
 * @param {{ now: number }} clock - The time
 * @returns {CheckDeps} The dependencies
 */
const depsOf = (t, host, clock = { now: NOW }) => ({
  services: t.services,
  host: { fetch: host.fetch, now: () => clock.now, keyCache: createKeyCache() },
  home: t.paths.home,
});

/**
 * Adds the profile `default` that 0.1.0's executor settings became: the
 * commit signer's key, the global default, no account and no hosts.
 *
 * @param {Awaited<ReturnType<typeof createTestServices>>} t - The services
 * @param {Record<string, unknown>} [fields] - Fields to change
 * @returns {Promise<{ id: string, updatedAt: number }>} The profile
 */
const addDefault = (t, fields = {}) =>
  t.services.git.createProfile({
    name: 'default',
    userName: 'Octo',
    userEmail: 'octo@example.com',
    signing: 'signer',
    publicKey: KEY,
    isDefault: true,
    ...fields,
  });

describe('git profile checks against GitHub without an account', () => {
  it('says the check is optional, then checks the GitHub user once one is set', async () => {
    await using t = await createTestServices();
    const host = createFakeHost({ [OCTO_KEYS]: { body: [{ key: KEY }] } });
    const deps = depsOf(t, host);
    const { id } = await addDefault(t);

    const before = await checkProfile(deps, id);
    assert.equal(before.status, 'info');
    assert.match(before.detail, /^can't check the key \(optional/);
    assert.match(
      before.detail,
      /vespiary git profiles set default --github-user <login>/
    );
    assert.equal(host.calls.length, 0);
    const doctor = await doctorChecks(t.services, NOW);
    const listed = doctor.find(check => check.id === 'git-profile-default');
    assert.equal(listed?.status, 'info');

    const changed = await t.services.git.updateProfile(id, {
      githubUser: 'octo',
    });
    assert.equal(changed.githubUser, 'octo');
    assert.equal(changed.lastCheck, null, 'a new user makes the check stale');
    const after = await checkProfile(deps, id);
    assert.equal(after.status, 'ok', after.detail);
    assert.equal(after.login, 'octo');
    assert.match(
      after.detail,
      /^verified: github\.com user octo lists the key; octo@example\.com must be a verified email/
    );
    assert.deepEqual(
      host.calls.map(call => [call.url, call.headers.authorization]),
      [['https://api.github.com/users/octo/ssh_signing_keys', undefined]],
      'one listing, the SSH one, without a token'
    );
    const stored = await t.services.git.getProfile(id);
    assert.equal(stored.lastCheck?.status, 'ok');

    await assert.rejects(
      t.services.git.updateProfile(id, { githubUser: '-octo' }),
      { code: 'E_INVALID' }
    );
    await assert.rejects(
      t.services.git.updateProfile(id, { githubUser: 'octo_corp' }),
      /an Enterprise Managed User, whose login has an underscore, cannot be checked without a token/
    );
    const cleared = await t.services.git.updateProfile(id, {
      githubUser: null,
    });
    assert.equal(cleared.githubUser, null);
  });

  it('reads the user from a noreply email, in both of its forms', async () => {
    assert.deepEqual(noreplyOf('583231+octo@users.noreply.github.com'), {
      id: '583231',
      login: 'octo',
    });
    assert.deepEqual(noreplyOf('Octo-Cat@users.noreply.github.com'), {
      id: null,
      login: 'Octo-Cat',
    });
    assert.equal(noreplyOf('octo@github.com'), null);
    assert.equal(noreplyOf('1+octo@users.noreply.github.example'), null);

    await using t = await createTestServices();
    const host = createFakeHost({
      [OCTO_ID]: { body: { login: 'octo', id: 583231 } },
      'GET https://api.github.com/users/octo/gpg_keys': {
        body: [{ key_id: 'AAAA', subkeys: [{ key_id: 'EFB07D0C08579088' }] }],
      },
    });
    const { id } = await addDefault(t, {
      userEmail: '583231+octo@users.noreply.github.com',
      signing: 'gpg',
      secret: 'ARMORED',
      publicKey: 'PUBLIC',
      keyId: 'C9B501A35C38EC86F9BCB335EFB07D0C08579088',
    });
    const deps = depsOf(t, host);
    const check = await checkProfile(deps, id);
    assert.equal(check.status, 'ok', check.detail);
    assert.match(
      check.detail,
      /^verified: github\.com user octo lists the key, and 583231\+octo@users\.noreply\.github\.com is their noreply address$/
    );
    await checkProfile(deps, id);
    assert.deepEqual(
      host.calls.map(call => [call.url, call.headers.authorization]),
      [
        ['https://api.github.com/user/583231', undefined],
        ['https://api.github.com/users/octo/gpg_keys', undefined],
      ],
      'who has the id, then the GPG listing, without a token, both reused'
    );
  });

  it("checks the user a noreply email's id has now, and says when the login in it differs", async () => {
    await using t = await createTestServices();
    let owner = 'octo';
    const host = createFakeHost({
      [OCTO_ID]: () => ({ body: { login: owner, id: 583231 } }),
      [OCTO_KEYS]: { body: [{ key: KEY }] },
      'GET https://api.github.com/users/stranger/ssh_signing_keys': {
        body: [],
      },
    });
    const { id } = await addDefault(t, {
      userEmail: '583231+oldname@users.noreply.github.com',
    });
    const renamed = await checkProfile(depsOf(t, host), id);
    assert.equal(renamed.status, 'ok', renamed.detail);
    assert.equal(renamed.login, 'octo');
    assert.match(
      renamed.detail,
      /is their noreply address\. The id 583231 in the noreply email is user octo now, not oldname: a rename, or a mistyped id$/
    );

    owner = 'stranger';
    const mistyped = await checkProfile(depsOf(t, host), id);
    assert.equal(mistyped.status, 'fail');
    assert.match(
      mistyped.detail,
      /^key not on that account: github\.com user stranger lists no such SSH signing key\..*is user stranger now, not oldname/
    );

    await t.services.git.updateProfile(id, {
      userEmail: '9+octo@users.noreply.github.com',
    });
    const unknown = await checkProfile(depsOf(t, host), id);
    assert.equal(unknown.status, 'fail');
    assert.equal(
      unknown.detail,
      'github.com has no user with the id 9 that 9+octo@users.noreply.github.com names: check the email'
    );
  });

  it('says when the key is not on that account, or there is no such user', async () => {
    await using t = await createTestServices();
    const host = createFakeHost({
      [OCTO_KEYS]: { body: [{ key: 'ssh-ed25519 AAAAother x' }] },
    });
    const { id } = await addDefault(t, { githubUser: 'octo' });
    const missing = await checkProfile(depsOf(t, host), id);
    assert.equal(missing.status, 'fail');
    assert.match(
      missing.detail,
      /^key not on that account: github\.com user octo lists no such SSH signing key\. .*settings\/ssh\/new, as a Signing Key/
    );

    await t.services.git.updateProfile(id, { githubUser: 'nobody' });
    const nobody = await checkProfile(depsOf(t, host), id);
    assert.equal(nobody.status, 'fail');
    assert.match(nobody.detail, /github\.com has no user nobody/);

    await t.services.git.updateProfile(id, {
      githubUser: null,
      userEmail: 'gone@users.noreply.github.com',
    });
    const renamed = await checkProfile(depsOf(t, host), id);
    assert.match(renamed.detail, /noreply email names no current user/);
  });

  it('reuses a listing that has the key, and reads one without it again', async () => {
    await using t = await createTestServices();
    let keys = [{ key: 'ssh-ed25519 AAAAother x' }];
    const host = createFakeHost({ [OCTO_KEYS]: () => ({ body: keys }) });
    const clock = { now: NOW };
    const deps = depsOf(t, host, clock);
    const { id } = await addDefault(t, { githubUser: 'octo' });

    const missing = await checkProfile(deps, id);
    assert.equal(missing.status, 'fail');
    keys = [{ key: KEY }];
    const added = await checkProfile(deps, id);
    assert.equal(added.status, 'ok', 'a key just added shows at once');
    assert.equal(host.calls.length, 2);

    clock.now += KEY_CACHE_MS - 1;
    const cached = await checkProfile(deps, id);
    assert.equal(cached.status, 'ok');
    assert.equal(host.calls.length, 2, 'no request while the listing is fresh');

    clock.now += 1;
    keys = [];
    const removed = await checkProfile(deps, id);
    assert.equal(removed.status, 'fail');
    assert.equal(host.calls.length, 3);
  });

  it('leaves GitHub alone once its rate limit runs out, until it resets', async () => {
    await using t = await createTestServices();
    const reset = Math.floor(NOW / 1000) + 600;
    /** @type {{ status: number, body: unknown, headers: Record<string, string> }} */
    let answer = {
      status: 403,
      body: { message: 'API rate limit exceeded' },
      headers: {
        'x-ratelimit-remaining': '0',
        'x-ratelimit-reset': String(reset),
      },
    };
    const host = createFakeHost({ [OCTO_KEYS]: () => answer });
    const clock = { now: NOW };
    const deps = depsOf(t, host, clock);
    const { id } = await addDefault(t, { githubUser: 'octo' });

    const limited = await checkProfile(deps, id);
    assert.equal(limited.status, 'warn');
    assert.match(
      limited.detail,
      /^can't check now: github\.com .* until 2026-12-18 12:10 UTC/
    );
    clock.now += 5 * 60_000;
    const waiting = await checkProfile(deps, id);
    assert.equal(waiting.status, 'warn');
    assert.equal(host.calls.length, 1, 'no request before the reset');

    clock.now = reset * 1000;
    answer = {
      status: 200,
      body: [{ key: 'ssh-ed25519 AAAAother x' }],
      headers: {
        'x-ratelimit-remaining': '0',
        'x-ratelimit-reset': String(reset + 3600),
      },
    };
    const last = await checkProfile(deps, id);
    assert.equal(last.status, 'fail', 'the last request still answers');
    const next = await checkProfile(deps, id);
    assert.equal(next.status, 'warn', 'and the one after waits');
    assert.equal(host.calls.length, 2);

    clock.now = (reset + 3600) * 1000;
    answer = {
      status: 429,
      body: { message: 'slow down' },
      headers: { 'retry-after': '30' },
    };
    const throttled = await checkProfile(deps, id);
    assert.equal(throttled.status, 'warn');
    assert.equal(host.calls.length, 3);
    clock.now += 29_000;
    await checkProfile(deps, id);
    assert.equal(host.calls.length, 3, 'retry-after is honoured');
    clock.now += 1000;
    answer = {
      status: 403,
      body: { message: 'You have exceeded a secondary rate limit.' },
      headers: {},
    };
    const secondary = await checkProfile(deps, id);
    assert.equal(secondary.status, 'warn', 'a limit named only in the message');
    assert.equal(host.calls.length, 4);
    clock.now += 59_000;
    await checkProfile(deps, id);
    assert.equal(host.calls.length, 4, 'waits a minute when it says no time');
  });

  it('cannot check when GitHub does not answer, without failing the profile', async () => {
    await using t = await createTestServices();
    const { id } = await addDefault(t, { githubUser: 'octo' });
    const deps = depsOf(t, {
      calls: [],
      fetch: () => Promise.reject(new Error('getaddrinfo ENOTFOUND')),
    });
    const check = await checkProfile(deps, id);
    assert.equal(check.status, 'warn');
    assert.match(
      check.detail,
      /^can't check now: api\.github\.com did not answer/
    );
  });
});

describe('git profile checks with an account', () => {
  it("checks a GitHub App's profile against the GitHub user it names, on the App's host", async () => {
    await using t = await createTestServices();
    const host = createFakeHost({
      'GET https://github.example.com/api/v3/users/octo/ssh_signing_keys': {
        body: [{ key: KEY }],
      },
    });
    const app = await t.services.git.createAccount({
      label: 'app',
      host: 'github.example.com',
      hostType: 'github',
      method: 'github-app',
      appId: '12',
      secret: 'pem',
    });
    const { id } = await addDefault(t, {
      accountId: app.id,
      userEmail: '1+other@users.noreply.github.com',
    });
    const unnamed = await checkProfile(depsOf(t, host), id);
    assert.equal(unnamed.status, 'info');
    assert.match(
      unnamed.detail,
      /account app is a GitHub App, not a user.*--github-user <login>\)$/
    );

    await t.services.git.updateProfile(id, { githubUser: 'octo' });
    const named = await checkProfile(depsOf(t, host), id);
    assert.equal(named.status, 'ok', named.detail);
    assert.match(named.detail, /^verified: github\.example\.com user octo/);

    await t.services.git.updateProfile(id, { githubUser: 'private' });
    const hidden = await checkProfile(
      depsOf(
        t,
        createFakeHost({
          'GET https://github.example.com/api/v3/users/private/ssh_signing_keys':
            { status: 401, body: { message: 'Requires authentication' } },
        })
      ),
      id
    );
    assert.equal(hidden.status, 'info', 'a host that lists keys only to users');
    assert.equal(
      hidden.detail,
      "can't check the key (optional: commits are signed either way): github.example.com shows nothing of user private without signing in (HTTP 401: Requires authentication), and the check sends no token"
    );
    const forbidden = await checkProfile(
      depsOf(
        t,
        createFakeHost({
          'GET https://github.example.com/api/v3/users/private/ssh_signing_keys':
            { status: 403, body: { message: 'Forbidden' } },
        })
      ),
      id
    );
    assert.equal(forbidden.status, 'info', 'a 403 that is no rate limit');
    assert.match(forbidden.detail, /\(HTTP 403: Forbidden\)/);
  });

  it('names both fixes for a GitHub SSH account without a username', async () => {
    await using t = await createTestServices();
    const ssh = await t.services.git.createAccount({
      label: 'deploy',
      host: 'github.com',
      hostType: 'github',
      method: 'ssh',
      secret: 'k',
    });
    const { id } = await addDefault(t, { accountId: ssh.id });
    const check = await checkProfile(depsOf(t, createFakeHost({})), id);
    assert.equal(check.status, 'info');
    assert.match(
      check.detail,
      /account deploy names no user\. To check it, set the GitHub user who holds the key \(vespiary git profiles set default --github-user <login>\), or set its username to the user who holds the key \(vespiary git accounts set deploy --username <user>\)$/
    );
  });

  it("prefers the user a noreply email names over the token's own", async () => {
    await using t = await createTestServices();
    const host = createFakeHost({ [OCTO_KEYS]: { body: [{ key: KEY }] } });
    const token = await t.services.git.createAccount({
      label: 'bot',
      host: 'github.com',
      hostType: 'github',
      method: 'token',
      secret: 'github_pat_bot',
    });
    const { id } = await addDefault(t, {
      accountId: token.id,
      userEmail: 'octo@users.noreply.github.com',
    });
    const check = await checkProfile(depsOf(t, host), id);
    assert.equal(check.status, 'ok', check.detail);
    assert.deepEqual(
      host.calls.map(call => call.url),
      ['https://api.github.com/users/octo/ssh_signing_keys'],
      "the bot's token is never asked who it is"
    );
  });

  it("lists GitLab keys by the token user's id, leaving out authentication-only keys", async () => {
    await using t = await createTestServices();
    const host = createFakeHost({
      'GET https://gitlab.example.com/api/v4/user': {
        body: { username: 'octo', id: 7 },
      },
      'GET https://gitlab.example.com/api/v4/users/7/keys': {
        body: [{ key: KEY, usage_type: 'auth' }],
      },
    });
    const lab = await t.services.git.createAccount({
      label: 'lab',
      host: 'gitlab.example.com',
      hostType: 'gitlab',
      method: 'token',
      secret: 'glpat',
    });
    const { id } = await addDefault(t, {
      accountId: lab.id,
      githubUser: 'ignored',
    });
    const check = await checkProfile(depsOf(t, host), id);
    assert.equal(check.status, 'fail');
    assert.match(check.detail, /gitlab\.example\.com user octo lists no such/);
    assert.doesNotMatch(check.detail, /settings\/ssh/);
    assert.match(
      check.detail,
      /\. The GitHub user ignored is not used: the key is checked on gitlab\.example\.com, the host of account lab$/
    );

    const ssh = await t.services.git.createAccount({
      label: 'deploy',
      host: 'gitlab.example.com',
      hostType: 'gitlab',
      method: 'ssh',
      secret: 'k',
    });
    await t.services.git.updateProfile(id, { accountId: ssh.id });
    const nameless = await checkProfile(depsOf(t, host), id);
    assert.equal(nameless.status, 'info');
    assert.match(
      nameless.detail,
      /To check it, set its username to the user who holds the key \(vespiary git accounts set deploy --username <user>\)\. The GitHub user ignored is not used/
    );
  });
});

describe('git profile checks stored before a profile could name a GitHub user', () => {
  const STALE = /** @type {const} */ ({
    status: 'warn',
    at: NOW,
    detail:
      'no account on a known host to check the key against (set the profile account)',
  });

  it('shows a profile nothing can check as info in doctor, whatever an older check stored', async () => {
    await using t = await createTestServices();
    const profile = /** @type {{ id: string, updatedAt: number }} */ (
      await addDefault(t)
    );
    await t.services.git.recordProfileCheck(
      profile.id,
      profile.updatedAt,
      STALE
    );
    const checks = await doctorChecks(t.services, NOW);
    const check = checks.find(item => item.id === 'git-profile-default');
    assert.equal(check?.status, 'info');
    assert.match(check?.detail ?? '', /^can't check the key \(optional/);
  });

  for (const driver of DRIVERS) {
    it(`forgets the warnings they stored, on upgrade (${driver})`, async () => {
      await using t = await createTestStore(driver, { migrate: false });
      const at = MIGRATIONS.findIndex(
        migration => migration.id === '010_git_profile_github_user'
      );
      await migrate(t.store, { migrations: MIGRATIONS.slice(0, at) });
      /**
       * Adds a profile as an older version stored it.
       *
       * @param {string} name - The profile
       * @param {object | null} check - Its last check
       * @returns {Promise<unknown>} The insert
       */
      const insert = (name, check) =>
        t.store.run(
          `INSERT INTO git_profiles (id, name, user_name, user_email, signing, public_key, hosts,
             is_default, last_check, created_at, updated_at)
             VALUES (?, ?, 'Octo', ?, 'signer', ?, '[]', 0, ?, ?, ?)`,
          [
            `gp_${name}`,
            name,
            '583231+octo@users.noreply.github.com',
            KEY,
            check === null ? null : JSON.stringify(check),
            NOW,
            NOW,
          ]
        );
      await insert('stale', STALE);
      await insert('verified', {
        status: 'ok',
        at: NOW,
        detail: 'key registered on github.com user octo',
      });
      await insert('missing', {
        status: 'fail',
        at: NOW,
        detail: 'key not registered as a signing key on github.com user octo',
      });
      await insert('unchecked', null);

      await migrate(t.store);
      const rows = await t.store.all(
        'SELECT name, last_check, github_user FROM git_profiles ORDER BY name'
      );
      assert.deepEqual(
        rows.map(row => [
          row.name,
          fromJson(row.last_check, null)?.status ?? null,
          row.github_user,
        ]),
        [
          ['missing', 'fail', null],
          ['stale', null, null],
          ['unchecked', null, null],
          ['verified', 'ok', null],
        ]
      );
    });
  }
});
