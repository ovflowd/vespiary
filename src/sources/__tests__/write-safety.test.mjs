import assert from 'node:assert/strict';
import {
  chmod,
  link,
  mkdir,
  mkdtempDisposable,
  readdir,
  readFile,
  rm,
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

/** @import { ApplyResult, PullInput } from '../types.d.ts' */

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
 * @returns {Promise<{ input: PullInput, baseCommit: string, headCommit: string, hidden: string[] }>}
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
 * @returns {Promise<ApplyResult>} The outcome
 */
const writeBack = (job, changes) =>
  applyWrite({
    ...job.input,
    write: { baseCommit: job.baseCommit, headCommit: job.headCommit, changes },
  });

/**
 * A job that writes through the `current` link: the approval would show it as
 * a new file (a changed one on Samba, which follows the link in the pull),
 * and the write would land in releases/r1.
 *
 * @param {string} worktree - The job's worktree
 * @returns {Promise<void>}
 */
const throughLink = async worktree => {
  await mkdir(join(worktree, 'current'), { recursive: true });
  await writeFile(join(worktree, 'current', 'config.yml'), 'job\n');
};

describe('file remote write bytes', () => {
  it('writes nothing when a file no longer matches its blob id', async () => {
    await using server = await createFakeRemote();
    await using base = await mkdtempDisposable(join(tmpdir(), 'safe-'));
    await seed(server.dir);
    const job = await jobOnSnapshot(
      {
        base: base.path,
        tools: server.tools,
        remote: fakeRemote({ ...KINDS.sftp?.remote, root: 'site' }),
        credentials: { privateKey: FAKE_PRIVATE_KEY },
      },
      worktree => writeFile(join(worktree, 'readme.md'), 'approved\n')
    );
    const altered = {
      ...git,
      blob: async () => Buffer.from('not approved\n'),
    };

    await assert.rejects(
      writeBack({ ...job, input: { ...job.input, git: altered } }, [
        { path: 'readme.md', action: 'modify' },
      ]),
      /readme\.md does not match/
    );
    const kept = await readFile(join(server.dir, 'site', 'readme.md'), 'utf8');
    assert.equal(kept, 'read me\n');
  });
});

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
      // sftp never copies a link and Samba shows it as a folder, so only the
      // check at write time sees it.
      const action = remote.kind === 'smb' ? 'modify' : 'add';
      if (remote.kind === 'scp') {
        assert.deepEqual(set.changes, []);
        assert.deepEqual(set.skipped, [
          {
            path: 'current/config.yml',
            reason: 'at or under something the snapshot left out',
          },
        ]);
      } else if (remote.kind === 'smb') {
        assert.deepEqual(set.changes, [{ path: 'current/config.yml', action }]);
      }

      const result = await writeBack(job, [
        { path: 'current/config.yml', action },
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

describe('file remote write safety (lease)', () => {
  it('writes nothing once this node lost the lease on the project', async () => {
    await using server = await createFakeRemote();
    await using base = await mkdtempDisposable(join(tmpdir(), 'safe-'));
    await seed(server.dir);
    const remote = fakeRemote({ kind: 'sftp', root: 'site' });
    const job = await jobOnSnapshot(
      {
        base: base.path,
        tools: server.tools,
        remote,
        credentials: { privateKey: FAKE_PRIVATE_KEY },
      },
      worktree => writeFile(join(worktree, 'readme.md'), 'job\n')
    );
    const lost = new AbortController();
    lost.abort(new Error('lease lost'));

    await assert.rejects(
      applyWrite({
        ...job.input,
        signal: lost.signal,
        write: {
          baseCommit: job.baseCommit,
          headCommit: job.headCommit,
          changes: [{ path: 'readme.md', action: 'modify' }],
        },
      }),
      /lease lost/
    );
    const kept = await readFile(join(server.dir, 'site', 'readme.md'), 'utf8');
    assert.equal(kept, 'read me\n');
  });
});

describe('file remote write safety (modes and owners)', () => {
  for (const label of ['sftp', 'scp', 'smb']) {
    it(`writes a changed file over in place, keeping its mode and links (${label})`, async () => {
      await using server = await createFakeRemote();
      await using base = await mkdtempDisposable(join(tmpdir(), 'safe-'));
      await seed(server.dir);
      // A second name for the same file: replacing the file rather than
      // writing into it would leave this one with the old content, as it
      // would the file's owner, group and ACLs.
      await link(
        join(server.dir, 'site', 'secret.env'),
        join(server.dir, 'site', 'secret.link')
      );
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
      assert.equal(info.nlink, 2);
      const text = await readFile(
        join(server.dir, 'site', 'secret.link'),
        'utf8'
      );
      assert.equal(text, 'KEY=2\n');
      const names = await readdir(join(server.dir, 'site'));
      assert.ok(!names.some(name => name.includes('.vespiary-')));
    });
  }

  for (const label of ['sftp', 'scp']) {
    it(`turns execute on as the job did, following the read bits (${label})`, async () => {
      await using server = await createFakeRemote();
      await using base = await mkdtempDisposable(join(tmpdir(), 'safe-'));
      await seed(server.dir);
      await writeFile(join(server.dir, 'site', 'deploy.sh'), 'echo 1\n');
      await chmod(join(server.dir, 'site', 'deploy.sh'), 0o640);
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
        async worktree => {
          await writeFile(join(worktree, 'deploy.sh'), 'echo 2\n');
          await chmod(join(worktree, 'deploy.sh'), 0o755);
        }
      );

      const result = await writeBack(job, [
        { path: 'deploy.sh', action: 'modify' },
      ]);
      assert.equal(result.state, 'applied');
      const info = await stat(join(server.dir, 'site', 'deploy.sh'));
      assert.equal(info.mode & 0o777, 0o750);
    });
  }
});

describe('file remote write safety (Samba links and unreadable files)', () => {
  const smb = /** @type {(typeof KINDS)[string]} */ (KINDS.smb);

  it('never writes through a link Samba follows, out of the project folder', async () => {
    await using server = await createFakeRemote();
    await using base = await mkdtempDisposable(join(tmpdir(), 'safe-'));
    const share = server.dir;
    await mkdir(join(share, 'proj'));
    await mkdir(join(share, 'other', 'inner'), { recursive: true });
    await writeFile(join(share, 'proj', 'a.txt'), 'a\n');
    await writeFile(join(share, 'other', 'c.txt'), 'c\n');
    await writeFile(join(share, 'other', 'f.txt'), 'f\n');
    await writeFile(join(share, 'other', 'inner', 'd.txt'), 'd\n');
    await symlink('../other', join(share, 'proj', 'escape'));
    await symlink('../other/f.txt', join(share, 'proj', 'flink.txt'));
    // Out of the share: Samba hides it, so the pull never shows it.
    await symlink('/', join(share, 'proj', 'hidden'));
    const remote = fakeRemote({ ...smb.remote, root: 'proj' });
    const job = await jobOnSnapshot(
      {
        base: base.path,
        tools: server.tools,
        remote,
        credentials: smb.credentials,
      },
      async worktree => {
        await writeFile(join(worktree, 'escape', 'c.txt'), 'job\n');
        await writeFile(join(worktree, 'escape', 'new.txt'), 'job\n');
        await rm(join(worktree, 'escape', 'inner', 'd.txt'));
        await writeFile(join(worktree, 'flink.txt'), 'job\n');
        await mkdir(join(worktree, 'hidden'));
        await writeFile(join(worktree, 'hidden', 'x.txt'), 'job\n');
        await writeFile(join(worktree, 'a.txt'), 'job\n');
      }
    );
    const set = await changeSet(git, job.input.repoDir, {
      base: job.baseCommit,
      head: job.headCommit,
      smb: true,
      hidden: job.hidden,
    });
    const linked = set.changes.filter(change => change.path !== 'a.txt');
    assert.equal(linked.length, 5, 'the pull shows them as ordinary paths');

    const refused = await writeBack(job, set.changes);
    assert.equal(refused.state, 'conflict');
    assert.deepEqual(
      refused.conflicts.toSorted(),
      linked.map(change => change.path).toSorted()
    );
    for (const [name, text] of [
      ['c.txt', 'c\n'],
      ['f.txt', 'f\n'],
      [join('inner', 'd.txt'), 'd\n'],
    ]) {
      const kept = await readFile(join(share, 'other', name), 'utf8');
      assert.equal(kept, text, `${name} outside the project is untouched`);
    }
    const other = await readdir(join(share, 'other'));
    assert.ok(!other.includes('new.txt'));
    const a = await readFile(join(share, 'proj', 'a.txt'), 'utf8');
    assert.equal(a, 'a\n', 'a conflict writes nothing');

    const applied = await writeBack(job, [{ path: 'a.txt', action: 'modify' }]);
    assert.equal(applied.state, 'applied');
    const changed = await readFile(join(share, 'proj', 'a.txt'), 'utf8');
    assert.equal(changed, 'job\n');
  });

  it('leaves out a file it may not read, and never writes over it', async () => {
    await using server = await createFakeRemote({
      locked: ['proj/locked.txt'],
    });
    await using base = await mkdtempDisposable(join(tmpdir(), 'safe-'));
    await mkdir(join(server.dir, 'proj'));
    await writeFile(join(server.dir, 'proj', 'a.txt'), 'a\n');
    await writeFile(join(server.dir, 'proj', 'locked.txt'), 'theirs\n');
    const remote = fakeRemote({ ...smb.remote, root: 'proj' });
    const job = await jobOnSnapshot(
      {
        base: base.path,
        tools: server.tools,
        remote,
        credentials: smb.credentials,
      },
      worktree => writeFile(join(worktree, 'locked.txt'), 'job\n')
    );
    assert.deepEqual(job.hidden, ['locked.txt']);

    const set = await changeSet(git, job.input.repoDir, {
      base: job.baseCommit,
      head: job.headCommit,
      smb: true,
      hidden: job.hidden,
    });
    assert.deepEqual(set.changes, []);
    assert.deepEqual(set.skipped, [
      {
        path: 'locked.txt',
        reason: 'at or under something the snapshot left out',
      },
    ]);

    const result = await writeBack(job, [
      { path: 'locked.txt', action: 'add' },
    ]);
    assert.deepEqual(result, { state: 'conflict', conflicts: ['locked.txt'] });
    const kept = await readFile(join(server.dir, 'proj', 'locked.txt'), 'utf8');
    assert.equal(kept, 'theirs\n');
  });
});

describe(
  'file remote write safety against OpenSSH sftp-server',
  { skip: SFTP_SERVER ? false : 'no OpenSSH sftp-server here' },
  () => {
    it('finds the link a real sftp pull skips, and writes in place', async () => {
      await using server = await mkdtempDisposable(join(tmpdir(), 'real-'));
      await using base = await mkdtempDisposable(join(tmpdir(), 'safe-'));
      await seed(server.path);
      await link(
        join(server.path, 'site', 'secret.env'),
        join(server.path, 'site', 'secret.link')
      );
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
      const linked = await readFile(
        join(server.path, 'site', 'secret.link'),
        'utf8'
      );
      assert.equal(linked, 'KEY=2\n', 'sftp wrote into the file itself');
    });

    it('writes files whose names have letters outside ASCII', async () => {
      await using server = await mkdtempDisposable(join(tmpdir(), 'real-'));
      await using base = await mkdtempDisposable(join(tmpdir(), 'safe-'));
      const folder = join(server.path, 'site', 'Bücher');
      await mkdir(folder, { recursive: true });
      await writeFile(join(folder, 'räksmörgås ☃.txt'), 'old\n');
      await symlink('/elsewhere', join(folder, 'neu ü.txt'));
      const setup = {
        base: base.path,
        tools: realSftpTools(server.path),
        remote: fakeRemote({ root: 'site' }),
        credentials: { privateKey: FAKE_PRIVATE_KEY },
      };
      const job = await jobOnSnapshot(setup, async worktree => {
        const files = join(worktree, 'Bücher');
        await writeFile(join(files, 'räksmörgås ☃.txt'), 'new\n');
        await writeFile(join(files, 'neu ü.txt'), 'new\n');
      });

      // The link is not in the snapshot, only on the server.
      const refused = await writeBack(job, [
        { path: 'Bücher/neu ü.txt', action: 'add' },
      ]);
      assert.deepEqual(refused, {
        state: 'conflict',
        conflicts: ['Bücher/neu ü.txt'],
      });
      const applied = await writeBack(job, [
        { path: 'Bücher/räksmörgås ☃.txt', action: 'modify' },
      ]);
      assert.equal(applied.state, 'applied');
      const text = await readFile(join(folder, 'räksmörgås ☃.txt'), 'utf8');
      assert.equal(text, 'new\n');
    });
  }
);
