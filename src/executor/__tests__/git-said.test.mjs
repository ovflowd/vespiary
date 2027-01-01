import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { SYSTEM_PATH } from '#test/constants.mjs';
import { pushCause } from '#web/lib/push-outcome.mjs';

import {
  firstGitLine,
  gitConflict,
  GitFailure,
  shownGit,
  sortingText,
} from '../git-said.mjs';
import { git } from '../git.mjs';

const HINTED = [
  "error: could not lock config file 'remove the file manually'",
  'hint: Another git process seems to be running.',
  'remove the file manually to continue.',
].join('\n');

describe('what a failed Git tells a person', () => {
  it('is its first fatal or error line and no hint', () => {
    assert.equal(
      firstGitLine(`hint: run this\nwarning: a\nfatal: broke\nhint: then that`),
      'fatal: broke'
    );
    assert.equal(firstGitLine('hint: run this\nit broke'), 'it broke');
    assert.equal(shownGit(HINTED).includes('to continue'), false);
  });

  it('names a lock file in words of its own, with no command', () => {
    const shown = shownGit(
      "fatal: Unable to create '/srv/demo/.git/index.lock': File exists.\n\nremove the file manually to continue."
    );
    assert.doesNotMatch(shown, /manually/);
    assert.match(shown, /A lock file of an earlier Git run is in the way/);
    assert.doesNotMatch(shown, /\bgit (?:config|gc|worktree|fetch)\b|\brm /);
  });

  it('keeps the whole answer for the code that sorts failures', () => {
    const said = 'fatal: a\nerror: Could not read from promisor remote';
    const error = new GitFailure(`git merge failed: ${shownGit(said)}`, said);
    assert.doesNotMatch(error.message, /promisor/);
    assert.match(String(error), /from promisor remote/);
  });

  it('sorts a failed push as all of the answer does', () => {
    for (const said of [
      "fatal: 'x' does not appear to be a git repository\nfatal: Could not read from remote repository.",
      'fatal: it failed\nfatal: Authentication failed',
      'error: it failed\nserver certificate verification failed',
    ]) {
      const message = `git fetch failed: ${shownGit(said, 'fetch')}`;
      assert.equal(pushCause(message), pushCause(`git fetch failed: ${said}`));
    }
    // A local command says nothing about a Git host.
    assert.equal(
      shownGit('fatal: broke\nerror: connection.txt', 'commit'),
      'fatal: broke'
    );
  });
});

const REFUSED = 'fatal: Could not read from remote repository.';

describe('what Vespiary and SSH wrote around the line of Git', () => {
  for (const [said, shown] of [
    [
      `Host key verification failed.\r\n${REFUSED}`,
      /host key verification failed\.$/,
    ],
    [
      `git@example.org: Permission denied (publickey).\n${REFUSED}`,
      /permission denied \(publickey\)\.$/,
    ],
    [
      'fatal: x: smudge filter lfs failed\nFilters run in the sandbox of Git, which shows only programs in /usr.\n',
      /An external filter failed in the sandbox of Git/,
    ],
    [
      "fatal: unable to access 'u'\nwarning: not in Git's sandbox, SSL_CERT_FILE: chosen by a job\n",
      /CA settings were not given to Git in its sandbox\.$/,
    ],
  ]) {
    it(`has a sentence of its own for ${shown}`, () => {
      const message = shownGit(String(said), 'fetch');
      assert.match(message, /** @type {RegExp} */ (shown));
      assert.doesNotMatch(message, /chosen by a job|example\.org/);
      assert.equal(pushCause(message), pushCause(String(said)));
    });
  }

  it('reads them also after a long answer of Git', async t => {
    const bin = await mkdtemp(join(tmpdir(), 'vsp-said-'));
    t.after(() => rm(bin, { recursive: true, force: true }));
    await writeFile(
      join(bin, 'git'),
      `#!/bin/sh\necho 'fatal: broke' >&2\nprintf '%04000d\\n' 0 >&2\necho "warning: not in Git's sandbox, SSL_CERT_FILE: gone" >&2\nexit 1\n`,
      { mode: 0o700 }
    );
    await assert.rejects(
      git(['status'], { cwd: bin, env: { PATH: `${bin}:${SYSTEM_PATH}` } }),
      /were not given to Git in its sandbox/
    );
  });

  it('keeps the rest of a failed step off its message', () => {
    const error = gitConflict(
      'could not list all checkouts',
      'fatal: broke\nrun `rm -r /srv` to continue\n'
    );
    assert.equal(error.message, 'could not list all checkouts: fatal: broke');
    assert.match(sortingText(error), /to continue/);
  });
});
