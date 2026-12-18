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
  });
});
