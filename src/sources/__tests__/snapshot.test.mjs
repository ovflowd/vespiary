import assert from 'node:assert/strict';
import {
  mkdir,
  mkdtempDisposable,
  readdir,
  readFile,
  rm,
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
  TEST_COMMIT,
} from '#test/remote.mjs';

import { writeRunFiles } from '../credentials.mjs';
import { createSourceGit } from '../git.mjs';
import { pullSnapshot } from '../snapshot.mjs';
import { describeChanges } from '../summary.mjs';
import { transportOf } from '../transports.mjs';
import { applyWrite, changeSet } from '../writes.mjs';

/** @import { FileRemote, RemoteCredentials } from '../types.d.ts' */

const git = createSourceGit();
const clock = { now: () => Date.now() };

/** @type {Record<string, { remote: Partial<FileRemote>, credentials: RemoteCredentials }>} */
const KINDS = {
  sftp: {
    remote: { kind: 'sftp' },
    credentials: { privateKey: FAKE_PRIVATE_KEY },
  },
  'sftp (password)': {
    remote: { kind: 'sftp', auth: 'password' },
    credentials: { password: FAKE_PASSWORD },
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
 * Fills the fake server: two files, a link, a git folder and a cache.
 *
 * @param {string} dir - The server folder
 * @returns {Promise<void>}
 */
const seed = async dir => {
  await mkdir(join(dir, 'site', 'css'), { recursive: true });
  await mkdir(join(dir, 'site', 'cache'), { recursive: true });
  await mkdir(join(dir, 'site', '.git'), { recursive: true });
  await writeFile(join(dir, 'site', 'index.html'), '<h1>hi</h1>\n');
  await writeFile(join(dir, 'site', 'css', 'site.css'), 'body{}\n');
  await writeFile(join(dir, 'site', 'old.txt'), 'old\n');
  // A snapshot keeps what the remote holds, ignored or not.
  await writeFile(join(dir, 'site', '.gitignore'), 'old.txt\n');
  await writeFile(join(dir, 'site', 'cache', 'x.tmp'), 'tmp');
  await writeFile(join(dir, 'site', '.git', 'HEAD'), 'ref');
  await symlink('/etc/passwd', join(dir, 'site', 'passwd'));
};

/**
 * Commits a change in a worktree of the snapshot, like a job would.
 *
 * @param {string} repoDir - The snapshot repository
 * @param {string} base - A temporary folder for the worktree
 * @returns {Promise<{ baseCommit: string, headCommit: string }>} The commits
 */
const jobCommit = async (repoDir, base) => {
  const worktree = join(base, 'wt');
  const baseOut = await git.run(['rev-parse', 'HEAD'], { cwd: repoDir });
  const baseCommit = baseOut.trim();
  await git.run(
    ['worktree', 'add', '-b', 'vespiary/j1', worktree, baseCommit],
    {
      cwd: repoDir,
    }
  );
  await writeFile(join(worktree, 'index.html'), '<h1>changed</h1>\n');
  await mkdir(join(worktree, 'blog'));
  await writeFile(join(worktree, 'blog', 'post.md'), '# new\n');
  await rm(join(worktree, 'old.txt'));
  await symlink('index.html', join(worktree, 'alias.html'));
  await mkdir(join(worktree, 'cache'));
  await writeFile(join(worktree, 'cache', 'x.tmp'), 'job');
  await git.run(['add', '-A'], { cwd: worktree });
  await git.run([...TEST_COMMIT, 'commit', '-qm', 'job'], { cwd: worktree });
  const headOut = await git.run(['rev-parse', 'HEAD'], { cwd: worktree });
  const headCommit = headOut.trim();

  return { baseCommit, headCommit };
};

for (const [label, kind] of Object.entries(KINDS)) {
  describe(`file remote snapshots (${label})`, () => {
    it('pulls, commits, writes an approved change back and refuses a conflict', async () => {
      await using server = await createFakeRemote();
      await using base = await mkdtempDisposable(join(tmpdir(), 'snap-'));
      await seed(server.dir);
      const remote = fakeRemote({ ...kind.remote, root: 'site' });
      const repoDir = join(base.path, 'repos', 'site');
      const input = {
        home: base.path,
        project: 'site',
        repoDir,
        remote,
        credentials: kind.credentials,
        tools: server.tools,
        git,
        sync: { exclude: ['cache'] },
        clock,
      };

      const first = await pullSnapshot(input);
      assert.equal(first.files, 4);
      assert.equal(first.changed, true);
      // sftp never copies a link, so it does not even list one as skipped,
      // and Samba hides one that leads out of the share.
      assert.equal(
        first.skipped.some(entry => entry.path === 'passwd'),
        remote.kind === 'scp'
      );
      assert.ok(first.skipped.some(entry => entry.path === '.git'));
      const tracked = await git.run(
        ['ls-tree', '-r', '--name-only', first.commit],
        { cwd: repoDir }
      );
      assert.deepEqual(tracked.trim().split('\n').toSorted(), [
        '.gitignore',
        'css/site.css',
        'index.html',
        'old.txt',
      ]);

      const fresh = await pullSnapshot(input);
      assert.equal(fresh.commit, first.commit, 'a fresh snapshot is reused');
      const again = await pullSnapshot({ ...input, force: true });
      assert.equal(again.commit, first.commit);
      assert.equal(again.changed, false);

      const { baseCommit, headCommit } = await jobCommit(repoDir, base.path);
      const set = await changeSet(git, repoDir, {
        base: baseCommit,
        head: headCommit,
        smb: remote.kind === 'smb',
        exclude: ['cache'],
      });
      assert.deepEqual(
        set.changes.toSorted((a, b) => a.path.localeCompare(b.path)),
        [
          { path: 'blog/post.md', action: 'add' },
          { path: 'index.html', action: 'modify' },
          { path: 'old.txt', action: 'delete' },
        ]
      );
      assert.deepEqual(set.skipped, [
        { path: 'alias.html', reason: 'symbolic link' },
        { path: 'cache/x.tmp', reason: 'excluded' },
      ]);
      assert.match(describeChanges(set, 2000).text, /add: `blog\/post\.md`/);

      const write = { baseCommit, headCommit, changes: set.changes };
      await writeFile(join(server.dir, 'site', 'index.html'), 'edited live\n');
      const refused = await applyWrite({ ...input, write });
      assert.deepEqual(refused, {
        state: 'conflict',
        conflicts: ['index.html'],
      });
      const untouched = await readdir(join(server.dir, 'site'));
      assert.ok(!untouched.includes('blog'), 'a conflict writes nothing');

      await writeFile(join(server.dir, 'site', 'index.html'), '<h1>hi</h1>\n');
      const applied = await applyWrite({ ...input, write });
      assert.equal(applied.state, 'applied');
      const index = await readFile(
        join(server.dir, 'site', 'index.html'),
        'utf8'
      );
      assert.equal(index, '<h1>changed</h1>\n');
      const post = await readFile(
        join(server.dir, 'site', 'blog', 'post.md'),
        'utf8'
      );
      assert.equal(post, '# new\n');
      const after = await readdir(join(server.dir, 'site'));
      assert.ok(!after.includes('old.txt'));
      assert.ok(!after.includes('alias.html'), 'links are never written');
      const cache = await readFile(
        join(server.dir, 'site', 'cache', 'x.tmp'),
        'utf8'
      );
      assert.equal(cache, 'tmp', 'an excluded path is never written');

      const calls = await server.calls();
      assert.ok(calls.length > 0);
      for (const call of calls) {
        assert.ok(
          !call.args.some(arg => arg.includes(FAKE_PASSWORD)),
          'no password in argv'
        );
      }

      const runDir = await readdir(join(base.path, 'sources', 'run'));
      assert.deepEqual(runDir, [], 'credential files are removed');
    });

    it('lists a folder, folders first', async () => {
      await using server = await createFakeRemote();
      await using base = await mkdtempDisposable(join(tmpdir(), 'snap-'));
      await seed(server.dir);
      const remote = fakeRemote({ ...kind.remote, root: '.' });
      const files = await writeRunFiles(base.path, remote, kind.credentials);
      try {
        const entries = await transportOf(remote.kind).list(
          { tools: server.tools, remote, files },
          'site'
        );
        assert.equal(entries[0]?.type, 'dir');
        assert.ok(entries.some(entry => entry.name === 'index.html'));
      } finally {
        await files.dispose();
      }
    });
  });
}

describe('file remote snapshots after a job', () => {
  it('holds what was pulled, whatever the job left in the repository', async () => {
    await using server = await createFakeRemote();
    await using base = await mkdtempDisposable(join(tmpdir(), 'snap-'));
    await seed(server.dir);
    const repoDir = join(base.path, 'repos', 'site');
    const input = {
      home: base.path,
      project: 'site',
      repoDir,
      remote: fakeRemote({ ...KINDS.sftp.remote, root: 'site' }),
      credentials: KINDS.sftp.credentials,
      tools: server.tools,
      git,
      sync: { exclude: ['cache'] },
      force: true,
      clock,
    };
    await pullSnapshot(input);
    const { headCommit } = await jobCommit(repoDir, base.path);
    for (const args of [
      ['update-ref', 'refs/heads/vespiary/source', headCommit],
      ['read-tree', headCommit],
      ['update-index', '--assume-unchanged', 'index.html'],
    ]) {
      await git.run(args, { cwd: repoDir });
    }
    const { commit } = await pullSnapshot(input);
    const page = await git.run(['show', `${commit}:index.html`], {
      cwd: repoDir,
    });
    assert.equal(page, '<h1>hi</h1>\n');
  });
});

describe('file remote host keys', () => {
  it('fails, without reading anything, when the server key is not the pin', async () => {
    await using server = await createFakeRemote();
    await using base = await mkdtempDisposable(join(tmpdir(), 'snap-'));
    await seed(server.dir);
    const remote = fakeRemote({
      root: 'site',
      hostKey: {
        type: 'ssh-ed25519',
        key: 'AAAAC3NzaC1lZDI1NTE5AAAAIG90aGVy',
        fingerprint: 'SHA256:y',
        pinnedAt: 0,
        pinnedBy: null,
      },
    });
    await assert.rejects(
      pullSnapshot({
        home: base.path,
        project: 'site',
        repoDir: join(base.path, 'repo'),
        remote,
        credentials: { privateKey: FAKE_PRIVATE_KEY },
        tools: server.tools,
        git,
        clock,
      }),
      error => {
        assert.equal(/** @type {any} */ (error).code, 'E_CONFLICT');
        assert.equal(
          /** @type {any} */ (error).details.reason,
          'host_key_changed'
        );

        return true;
      }
    );
  });

  it('refuses an SSH remote with no pin', async () => {
    await using server = await createFakeRemote();
    await using base = await mkdtempDisposable(join(tmpdir(), 'snap-'));
    const remote = fakeRemote({ hostKey: null });
    const files = await writeRunFiles(base.path, remote, {
      privateKey: FAKE_PRIVATE_KEY,
    });
    try {
      await assert.rejects(
        transportOf('sftp').list({ tools: server.tools, remote, files }, ''),
        /pin the host key/
      );
    } finally {
      await files.dispose();
    }
  });

  it('reports a server that is down as unavailable', async () => {
    await using server = await createFakeRemote({ fail: 'sftp' });
    await using base = await mkdtempDisposable(join(tmpdir(), 'snap-'));
    const remote = fakeRemote();
    const files = await writeRunFiles(base.path, remote, {
      privateKey: FAKE_PRIVATE_KEY,
    });
    try {
      await assert.rejects(
        transportOf('sftp').list({ tools: server.tools, remote, files }, ''),
        /listing on box failed: sftp: connection refused/
      );
    } finally {
      await files.dispose();
    }
  });
});
