import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import { createGitModule } from '#git/index.mjs';
import { startTestDaemon } from '#test/daemon.mjs';
import { createFakeHost } from '#test/fake-git-host.mjs';

import { cli } from './fixtures/cli.mjs';

/** @import { TestDaemon } from '#test/types.d.ts' */

const KEY =
  'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOsQWzXhKpH/2u1ZwxsVuEGKAB3epAsGI7y8VsOQxlUI signer';

const github = createFakeHost({
  'GET https://api.github.com/users/octo/ssh_signing_keys': {
    body: [{ key: KEY }],
  },
});

/** @type {TestDaemon} */
let d;

/**
 * Runs `vespiary <args>` against the test daemon.
 *
 * @param {string[]} args - The arguments
 * @returns {ReturnType<typeof cli>} The result
 */
const run = args => cli(args, { env: { VESPIARY_SOCKET: d.socket } });

before(async () => {
  d = await startTestDaemon({
    modules: [createGitModule({ fetch: github.fetch })],
  });
});

after(async () => {
  await d.stop();
});

describe('vespiary git profiles', () => {
  it('changes the exact id and preserves the key of a profile named after it', async () => {
    const { git, secrets } = d.services;
    const identity = {
      userName: 'Bot',
      userEmail: 'bot@example.com',
      signing: /** @type {const} */ ('ssh'),
      publicKey: KEY,
    };
    const a = await git.createProfile({
      ...identity,
      name: 'zzz',
      secret: 'first',
    });
    const b = await git.createProfile({
      ...identity,
      name: 'bbb',
      secret: 'second',
    });
    await git.updateProfile(b.id, { name: a.id });

    const result = await run([
      'git',
      'profiles',
      'set',
      a.id,
      '--signing',
      'none',
    ]);
    assert.equal(result.code, 0, result.stderr);
    const changed = await git.getProfile(a.id);
    const kept = await git.getProfile(b.id);
    assert.equal(changed.signing, 'none');
    assert.equal(changed.secretRef, null);
    assert.equal(kept.signing, 'ssh');
    assert.equal(kept.secretRef, b.secretRef);
    const secret = await secrets.resolve(kept.secretRef);
    assert.equal(secret, 'second');
  });

  it('refuses an ambiguous profile name', async t => {
    const profile = await d.services.git.createProfile({
      name: 'duplicate',
      userName: 'Bot',
      userEmail: 'bot@example.com',
    });
    t.mock.method(d.services.git, 'listProfiles', async () => [
      profile,
      { ...profile, id: 'another' },
    ]);
    const result = await run(['git', 'profiles', 'key', profile.name]);
    assert.notEqual(result.code, 0);
    assert.match(result.stderr, /ambiguous.*duplicate.*id/i);
  });

  it('hides private key diagnostics on add and set', async () => {
    await d.services.git.createProfile({
      name: 'bad',
      userName: 'Bot',
      userEmail: 'bot@example.com',
    });
    for (const args of [
      ['add', 'import', '--user-name', 'Bot', '--email', 'bot@example.com'],
      ['set', 'bad'],
    ]) {
      const result = await cli(
        ['git', 'profiles', ...args, '--signing', 'gpg', '--key', 'env:KEY'],
        {
          env: {
            VESPIARY_SOCKET: d.socket,
            KEY: '-----BEGIN PGP PRIVATE KEY BLOCK-----\nSENSITIVEKEYBYTES\n\ninvalid\n-----END PGP PRIVATE KEY BLOCK-----',
          },
        }
      );
      assert.notEqual(result.code, 0);
      assert.match(result.stderr, /Key operation failed/);
      assert.doesNotMatch(result.stdout + result.stderr, /SENSITIVEKEYBYTES/);
    }
    const invalid = await run([
      'git',
      'profiles',
      'set',
      'bad',
      '--key',
      'env:MISSING',
    ]);
    assert.match(invalid.stderr, /--key requires/);
  });

  it('resets the signer key only on explicit request', async () => {
    await d.services.settings.update('executor', {
      signing: { publicKey: KEY },
    });
    const custom = 'ssh-ed25519 AAAA custom';
    await d.services.git.createProfile({
      name: 'custom',
      userName: 'Bot',
      userEmail: 'bot@example.com',
      signing: 'signer',
      publicKey: custom,
      signerSocket: '/custom',
    });
    const args = ['git', 'profiles', 'set', 'custom', '--json'];
    const kept = await run([...args, '--user-name', 'Other']);
    assert.equal(kept.json().publicKey, custom);
    const reset = await run([...args, '--no-public-key']);
    assert.equal(reset.code, 0, reset.stderr);
    assert.equal(reset.json().publicKey, KEY);
    assert.equal(reset.json().signerSocket, '/custom');
  });

  it('checks the key against the GitHub user a profile names, and says without one that the check is optional', async () => {
    const added = await run([
      'git',
      'profiles',
      'add',
      'default',
      '--user-name',
      'Octo',
      '--email',
      'octo@example.com',
      '--signing',
      'signer',
      '--public-key',
      KEY,
      '--default',
    ]);
    assert.equal(added.code, 0, added.stderr);

    const optional = await run(['git', 'profiles', 'check', 'default']);
    assert.equal(optional.code, 0, 'a check that cannot run is no failure');
    assert.match(optional.stdout, /^info: can't check the key \(optional/);
    assert.equal(optional.stderr, '');
    const doctor = await run(['git', 'doctor']);
    assert.match(doctor.stdout, /^info git profile default: can't check/m);

    const set = await run([
      'git',
      'profiles',
      'set',
      'default',
      '--github-user',
      'octo',
      '--json',
    ]);
    assert.equal(set.json().githubUser, 'octo');
    const listed = await run(['git', 'profiles', 'ls']);
    assert.match(listed.stdout, /GITHUB USER/);
    assert.match(
      listed.stdout,
      /^\S+\s+default\s+octo@example\.com\s+signer\s+octo\s/m
    );
    const verified = await run(['git', 'profiles', 'check', 'default']);
    assert.equal(verified.code, 0, verified.stderr);
    assert.match(verified.stdout, /ok: verified: github\.com user octo/);
    assert.equal(github.calls.length, 1);

    const cleared = await run([
      'git',
      'profiles',
      'set',
      'default',
      '--no-github-user',
      '--json',
    ]);
    assert.equal(cleared.json().githubUser, null);
    assert.equal(cleared.json().isDefault, true);
    const unsigned = await run([
      'git',
      'profiles',
      'set',
      'default',
      '--signing',
      'none',
      '--no-default',
      '--no-host',
      '--no-account',
      '--json',
    ]);
    assert.equal(unsigned.code, 0, unsigned.stderr);
    assert.equal(unsigned.json().publicKey, null);
    assert.equal(unsigned.json().isDefault, false);
    assert.deepEqual(unsigned.json().hosts, []);
  });
});
