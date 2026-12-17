import assert from 'node:assert/strict';
import {
  chmod,
  mkdir,
  mkdtempDisposable,
  readdir,
  readFile,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import {
  createFakeRemote,
  FAKE_PASSWORD,
  FAKE_PRIVATE_KEY,
  fakeRemote,
  realSftpTools,
  SFTP_SERVER,
  TEST_COMMIT,
} from '#test/remote.mjs';

import { createSourceGit } from '../git.mjs';
import { pullSnapshot } from '../snapshot.mjs';
import { applyWrite, changeSet } from '../writes.mjs';

/**
 * @import {
 *   FileChange,
 *   FileRemote,
 *   RemoteCredentials,
 *   SourceTools,
 * } from '../types.d.ts'
 */

const git = createSourceGit();
const clock = { now: () => Date.now() };

/** @type {Record<string, { remote: Partial<FileRemote>, credentials: RemoteCredentials }>} */
const KINDS = {
  sftp: {
    remote: { kind: 'sftp' },
    credentials: { privateKey: FAKE_PRIVATE_KEY },
  },
  scp: {
    remote: { kind: 'scp' },
    credentials: { privateKey: FAKE_PRIVATE_KEY },
  },
  smb: {
    remote: { kind: 'smb', share: 'docs', hostKey: null, auth: 'password' },
    credentials: { password: FAKE_PASSWORD },
  },
};

/**
 * Fills a server folder: a site whose `current` is a link to one of its
 * releases, as Capistrano deploys, and a file only its owner may read.
 *
 * @param {string} dir - The server folder
 * @returns {Promise<void>}
 */
const seed = async dir => {
  await mkdir(join(dir, 'site', 'releases', 'r1'), { recursive: true });
  await writeFile(join(dir, 'site', 'releases', 'r1', 'config.yml'), 'r1\n');
  await symlink('releases/r1', join(dir, 'site', 'current'));
  await writeFile(join(dir, 'site', 'readme.md'), 'read me\n');
  await writeFile(join(dir, 'site', 'secret.env'), 'KEY=1\n');
  await chmod(join(dir, 'site', 'secret.env'), 0o600);
};

/**
 * Pulls the site, then commits a job's edit on a branch of the snapshot.
 *
 * @param {{ base: string, tools: SourceTools, remote: FileRemote, credentials: RemoteCredentials }}
 * setup - A temporary folder, the tools and the remote
 * @param {(worktree: string) => Promise<void>} edit - The job's work
 * @returns {Promise<{ input: import('../types.d.ts').PullInput, baseCommit: string, headCommit: string, hidden: string[] }>}
 * What applyWrite needs, the commits and what the pull skipped
 */
const jobOnSnapshot = async (setup, edit) => {
  const repoDir = join(setup.base, 'repos', 'site');
  const input = {
    home: setup.base,
    project: 'p1',
    repoDir,
    remote: setup.remote,
    credentials: setup.credentials,
    tools: setup.tools,
    git,
    clock,
  };
  const state = await pullSnapshot(input);
  const worktree = join(setup.base, 'wt');
  await git.run(
    ['worktree', 'add', '-b', 'vespiary/j', worktree, state.commit],
    {
      cwd: repoDir,
    }
  );
  await edit(worktree);
  await git.run(['add', '-A'], { cwd: worktree });
  await git.run([...TEST_COMMIT, 'commit', '-qm', 'job'], { cwd: worktree });
  const head = await git.run(['rev-parse', 'HEAD'], { cwd: worktree });

  return {
    input,
    baseCommit: state.commit,
    headCommit: head.trim(),
    hidden: state.skipped.map(entry => entry.path),
  };
};

/**
 * Writes `changes` of a job back, whatever the change set would hold back.
 *
 * @param {Awaited<ReturnType<typeof jobOnSnapshot>>} job - The job
 * @param {FileChange[]} changes - The changes to write
 * @returns {Promise<import('../types.d.ts').ApplyResult>} The outcome
 */
const writeBack = (job, changes) =>
  applyWrite({
    ...job.input,
    write: { baseCommit: job.baseCommit, headCommit: job.headCommit, changes },
  });

/**
 * A job that writes through the `current` link: the approval would show it as
 * a new file, and the write would land in releases/r1.
 *
 * @param {string} worktree - The job's worktree
 * @returns {Promise<void>}
 */
const throughLink = async worktree => {
  await mkdir(join(worktree, 'current'));
  await writeFile(join(worktree, 'current', 'config.yml'), 'job\n');
};

for (const [label, kind] of Object.entries(KINDS)) {
  describe(`file remote write safety (${label})`, () => {
    it('never writes through a link the snapshot left out', async () => {
      await using server = await createFakeRemote();
      await using base = await mkdtempDisposable(join(tmpdir(), 'safe-'));
      await seed(server.dir);
      const remote = fakeRemote({ ...kind.remote, root: 'site' });
      const job = await jobOnSnapshot(
        {
          base: base.path,
          tools: server.tools,
          remote,
          credentials: kind.credentials,
        },
        throughLink
      );

      const set = await changeSet(git, job.input.repoDir, {
        base: job.baseCommit,
        head: job.headCommit,
        smb: remote.kind === 'smb',
        hidden: job.hidden,
      });
      // sftp never copies a link, so only the check at write time sees it.
      if (remote.kind !== 'sftp') {
        assert.deepEqual(set.changes, []);
        assert.deepEqual(set.skipped, [
          {
            path: 'current/config.yml',
            reason: 'under a link or special file on the remote',
          },
        ]);
      }

      const result = await writeBack(job, [
        { path: 'current/config.yml', action: 'add' },
      ]);
      assert.deepEqual(result, {
        state: 'conflict',
        conflicts: ['current/config.yml'],
      });
      const release = await readFile(
        join(server.dir, 'site', 'releases', 'r1', 'config.yml'),
        'utf8'
      );
      assert.equal(release, 'r1\n');
    });

    it('refuses a new file whose name differs only by case', async () => {
      await using server = await createFakeRemote();
      await using base = await mkdtempDisposable(join(tmpdir(), 'safe-'));
      await seed(server.dir);
      const remote = fakeRemote({ ...kind.remote, root: 'site' });
      const job = await jobOnSnapshot(
        {
          base: base.path,
          tools: server.tools,
          remote,
          credentials: kind.credentials,
        },
        worktree => writeFile(join(worktree, 'README.md'), 'shout\n')
      );

      const result = await writeBack(job, [
        { path: 'README.md', action: 'add' },
      ]);
      assert.deepEqual(result, { state: 'conflict', conflicts: ['README.md'] });
      const names = await readdir(join(server.dir, 'site'));
      assert.ok(!names.includes('README.md'));
    });
  });
}

describe('file remote write safety (modes)', () => {
  for (const label of ['sftp', 'scp']) {
    it(`keeps the mode of a file it replaces (${label})`, async () => {
      await using server = await createFakeRemote();
      await using base = await mkdtempDisposable(join(tmpdir(), 'safe-'));
      await seed(server.dir);
      const kind = KINDS[label];
      assert.ok(kind);
      const remote = fakeRemote({ ...kind.remote, root: 'site' });
      const job = await jobOnSnapshot(
        {
          base: base.path,
          tools: server.tools,
          remote,
          credentials: kind.credentials,
        },
        worktree => writeFile(join(worktree, 'secret.env'), 'KEY=2\n')
      );

      const result = await writeBack(job, [
        { path: 'secret.env', action: 'modify' },
      ]);
      assert.equal(result.state, 'applied');
      const info = await stat(join(server.dir, 'site', 'secret.env'));
      assert.equal(info.mode & 0o777, 0o600);
      const text = await readFile(
        join(server.dir, 'site', 'secret.env'),
        'utf8'
      );
      assert.equal(text, 'KEY=2\n');
    });
  }
});

describe(
  'file remote write safety against OpenSSH sftp-server',
  { skip: SFTP_SERVER ? false : 'no OpenSSH sftp-server here' },
  () => {
    it('finds the link a real sftp pull skips, and keeps modes', async () => {
      await using server = await mkdtempDisposable(join(tmpdir(), 'real-'));
      await using base = await mkdtempDisposable(join(tmpdir(), 'safe-'));
      await seed(server.path);
      const setup = {
        base: base.path,
        tools: realSftpTools(server.path),
        remote: fakeRemote({ root: 'site' }),
        credentials: { privateKey: FAKE_PRIVATE_KEY },
      };
      const job = await jobOnSnapshot(setup, async worktree => {
        await throughLink(worktree);
        await writeFile(join(worktree, 'secret.env'), 'KEY=2\n');
      });

      const refused = await writeBack(job, [
        { path: 'current/config.yml', action: 'add' },
        { path: 'secret.env', action: 'modify' },
      ]);
      assert.deepEqual(refused, {
        state: 'conflict',
        conflicts: ['current/config.yml'],
      });
      const release = await readFile(
        join(server.path, 'site', 'releases', 'r1', 'config.yml'),
        'utf8'
      );
      assert.equal(release, 'r1\n');

      const applied = await writeBack(job, [
        { path: 'secret.env', action: 'modify' },
      ]);
      assert.equal(applied.state, 'applied');
      const info = await stat(join(server.path, 'site', 'secret.env'));
      assert.equal(info.mode & 0o777, 0o600);
      const names = await readdir(join(server.path, 'site'));
      assert.ok(!names.some(name => name.includes('.vespiary-')));
    });
  }
);
