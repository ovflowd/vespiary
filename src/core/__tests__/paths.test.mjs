import assert from 'node:assert/strict';
import {
  mkdtemp,
  mkdtempDisposable,
  mkdir,
  writeFile,
  readdir,
  rm,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, posix, win32, resolve } from 'node:path';
import { describe, it } from 'node:test';

import {
  createPaths,
  ensureHomeDirs,
  homeSelection,
  resolveHome,
} from '../paths.mjs';

describe('paths', () => {
  for (const platform of /** @type {const} */ (['linux', 'darwin', 'win32'])) {
    it(`selects explicit, rc.3 and fresh homes on ${platform}`, () => {
      const path = platform === 'win32' ? win32 : posix;
      const user = platform === 'win32' ? 'C:\\Users\\me' : '/home/me';
      const env = {
        HOME: user,
        LOCALAPPDATA: path.join(user, 'Local'),
        XDG_DATA_HOME: path.join(user, 'x'),
      };
      const target = {
        linux: '/home/me/x/vespiary',
        darwin: '/home/me/Library/Application Support/Vespiary',
        win32: 'C:\\Users\\me\\Local\\Vespiary',
      }[platform];
      const legacy = path.join(env.XDG_DATA_HOME, 'vespiary');
      const files = new Set();
      assert.equal(
        homeSelection(env, platform, f => files.has(f)).home,
        target
      );
      for (const name of ['config.yaml', 'master.key', 'vespiary.db']) {
        files.clear();
        files.add(path.join(legacy, name));
        assert.equal(
          homeSelection(env, platform, f => files.has(f)).home,
          legacy
        );
        files.add(path.join(target, 'config.yaml'));
        assert.equal(
          homeSelection(env, platform, f => files.has(f)).home,
          legacy
        );
      }
      const custom = path.join(user, 'custom');
      assert.equal(
        homeSelection({ ...env, VESPIARY_HOME: custom }, platform, () => true)
          .home,
        custom
      );
      assert.equal(
        homeSelection({ HOME: user }, platform, () => true).home,
        path.join(user, '.local', 'share', 'vespiary')
      );
    });
  }

  it('recognizes real state in the native XDG directory', async () => {
    await using dir = await mkdtempDisposable(join(tmpdir(), 'vsp-'));
    const env = {
      HOME: dir.path,
      XDG_DATA_HOME: dir.path,
      LOCALAPPDATA: join(dir.path, 'local'),
    };
    const legacy = join(dir.path, 'vespiary');
    await mkdir(legacy);
    const fresh =
      new Map([
        ['win32', join(env.LOCALAPPDATA, 'Vespiary')],
        [
          'darwin',
          join(dir.path, 'Library', 'Application Support', 'Vespiary'),
        ],
      ]).get(process.platform) ?? legacy;
    assert.equal(resolveHome(env), fresh);
    await writeFile(join(legacy, 'master.key'), 'key');
    assert.equal(resolveHome(env), legacy);
    assert.equal(resolveHome({ ...env, VESPIARY_HOME: dir.path }), dir.path);
  });

  it('lays out the home directory', () => {
    const root = resolve('v');
    const paths = createPaths(root);
    if (process.platform === 'win32') {
      assert.ok(paths.socket.startsWith('\\\\.\\pipe\\vespiary-'));
    } else {
      assert.equal(paths.socket, join(root, 'run', 'vespiary.sock'));
    }
    assert.equal(paths.db, join(root, 'vespiary.db'));
    assert.equal(
      paths.worktree('demo', 'j_1'),
      join(root, 'worktrees', 'demo', 'j_1')
    );
    assert.equal(paths.repo('demo'), join(root, 'repos', 'demo'));
    const job = paths.job('j_1');
    assert.equal(job.output, join(job.dir, 'output.jsonl'));
    assert.equal(job.status, join(job.dir, 'status.json'));
    assert.equal(job.scratch, join(job.dir, 'scratch'));
  });

  it('creates only the top-level directories something uses', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'vsp-paths-'));
    try {
      await ensureHomeDirs(createPaths(dir));
      const entries = await readdir(dir);
      assert.deepEqual(entries.toSorted(), [
        'files',
        'jobs',
        'logs',
        'orchestrator',
        'repos',
        'run',
        'worktrees',
      ]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('refuses path traversal in segments', () => {
    const paths = createPaths('/v');
    assert.throws(() => paths.job('../etc'), TypeError);
    assert.throws(() => paths.repo('a/b'), TypeError);
    assert.throws(() => paths.worktree('ok', '..'), TypeError);
  });
});
