import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import {
  lstat,
  mkdir,
  readdir,
  readFile,
  rename,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { promisify } from 'node:util';

import { stateFile } from '#executor/state.mjs';
import { QUEUE_NAMESPACE } from '#git/queue/constants.mjs';
import { createProject, createTestServices } from '#test/services.mjs';

import { createCommandRunner, runJanitor } from '../janitor.mjs';

/** @import { JanitorReport } from '../types.d.ts' */

const execFileAsync = promisify(execFile);
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const GIT_ENV = {
  PATH: process.env.PATH ?? '/usr/bin:/bin',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  HOME: '/nonexistent',
};
const IGNORED = [
  'node_modules/',
  'target/',
  '.venv/',
  'dist/',
  'build/',
  '__pycache__/',
  '.env',
  '*.sqlite',
  'data/',
].join('\n');

/**
 * @param {string[]} args
 * @param {{ cwd?: string, input?: string }} [options]
 * @returns {Promise<string>}
 */
async function git(args, options = {}) {
  const child = execFileAsync('git', args, { cwd: options.cwd, env: GIT_ENV });
  if (options.input !== undefined) {
    child.child.stdin?.end(options.input);
  }
  const { stdout } = await child;
  return stdout.trim();
}

/**
 * @param {string} root
 * @param {Record<string, string>} files - Contents by relative path
 */
async function put(root, files) {
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
  }
}

/**
 * @param {string} path
 * @param {number} at
 */
async function age(path, at) {
  const info = await lstat(path);
  if (info.isSymbolicLink()) {
    return;
  }
  if (info.isDirectory()) {
    const names = await readdir(path);
    for (const name of names) {
      await age(join(path, name), at);
    }
  }
  await utimes(path, at / 1000, at / 1000);
}

/**
 * @param {string} path
 * @returns {Promise<boolean>}
 */
async function exists(path) {
  try {
    await lstat(path);
    return true;
  } catch {
    return false;
  }
}

/** What an install and a build leave behind, and what nobody can rebuild. */
const LEFT_BEHIND = {
  'node_modules/dep/index.js': 'x'.repeat(5000),
  'packages/web/package.json': '{}',
  'packages/web/node_modules/dep/index.js': 'x',
  'packages/web/dist/app.js': 'x',
  'target/debug/app': 'x',
  '.venv/pyvenv.cfg': 'home = /usr',
  '.venv/lib/site.py': 'x',
  'tools/__pycache__/a.pyc': 'x',
  '.env': 'TOKEN=only-copy',
  'local.sqlite': 'only copy',
  'data/records.csv': 'only copy',
  'notes.txt': 'uncommitted source',
};
const REGENERABLE = [
  'node_modules',
  'packages/web/node_modules',
  'packages/web/dist',
  'target',
  '.venv',
  'tools/__pycache__',
];
const PRECIOUS = [
  '.env',
  'local.sqlite',
  'data/records.csv',
  'notes.txt',
  'package.json',
  'src/main.js',
];

/**
 * @param {string} dir
 * @param {string[]} paths
 * @returns {Promise<string[]>} Those that are still there
 */
const present = async (dir, paths) => {
  const found = await Promise.all(paths.map(path => exists(join(dir, path))));
  return paths.filter((_, index) => found[index]);
};

describe('janitor under disk pressure', () => {
  /** @type {Awaited<ReturnType<typeof createTestServices>>} */
  let t;
  /** @type {string} */
  let repo;
  const now = Date.now();

  /**
   * A job in `state` with a worktree that has uncommitted work, last touched
   * two days ago.
   *
   * @param {string} state
   * @param {Record<string, string>} [files]
   * @returns {Promise<{ id: string, dir: string }>}
   */
  const job = async (state, files = LEFT_BEHIND) => {
    const { id } = await t.services.queue.enqueue(
      { project: 'demo', title: state, prompt: 'p' },
      { by: 'test' }
    );
    await t.store.run(
      'UPDATE jobs SET state = ?, finished_at = ? WHERE id = ?',
      [state, now - 2 * DAY, id]
    );
    const dir = t.paths.worktree('demo', id);
    await git(['-C', repo, 'worktree', 'add', '-q', '-b', `v/${id}`, dir]);
    await put(dir, files);
    await age(dir, now - 2 * DAY);
    return { id, dir };
  };

  /**
   * @param {{ usedPct?: number, apply?: boolean }} [options]
   * @returns {Promise<JanitorReport>}
   */
  const run = ({ usedPct = 80, apply = true } = {}) =>
    runJanitor({
      services: t.services,
      paths: t.paths,
      nodeId: t.nodeId,
      now,
      apply,
      full: true,
      leader: false,
      deps: {
        git: createCommandRunner('git', GIT_ENV),
        docker: async () => ({ code: 0, stdout: '', stderr: '' }),
        busyPaths: async () => new Set(),
        diskUsage: async () => ({ usedPct, freeBytes: 10e9 }),
      },
    });

  beforeEach(async () => {
    t = await createTestServices();
    await createProject(t.services, 'demo');
    repo = t.paths.repo('demo');
    await mkdir(repo, { recursive: true });
    await git(['init', '-q', '-b', 'main', repo]);
    await put(repo, {
      '.gitignore': IGNORED,
      'package.json': '{}',
      'Cargo.toml': '',
      'src/main.js': 'main()',
    });
    await git(['-C', repo, 'add', '-A']);
    const tree = await git(['-C', repo, 'write-tree']);
    const commit = await git(
      ['-C', repo, 'hash-object', '-t', 'commit', '-w', '--stdin'],
      {
        input: `tree ${tree}\nauthor T <t@example.com> 1700000000 +0000\ncommitter T <t@example.com> 1700000000 +0000\n\nbase\n`,
      }
    );
    await git(['-C', repo, 'update-ref', 'refs/heads/main', commit]);
  });

  afterEach(async () => {
    await t.cleanup();
  });

  for (const state of ['failed', 'parked', 'cancelled', 'succeeded']) {
    it(`frees only what can be built again in a ${state} job's dirty worktree`, async () => {
      const { id, dir } = await job(state);
      const marker = join(t.paths.job(id).dir, 'setup.done');
      await put(t.paths.job(id).dir, { 'setup.done': 'npm ci' });

      const report = await run();

      const found1 = await present(dir, REGENERABLE);
      assert.deepEqual(found1, []);
      const found2 = await present(dir, PRECIOUS);
      assert.deepEqual(found2, PRECIOUS);
      const found3 = await exists(marker);
      assert.equal(found3, false, 'the setup runs again');
      const freed = report.actions.filter(
        action => action.what === 'dependencies' && action.done
      );
      // Two node_modules folders go as one action.
      assert.equal(freed.length, REGENERABLE.length - 1);
      assert.ok(report.reclaimableBytes >= 5000);
    });
  }

  it('leaves them alone without disk pressure', async () => {
    const { dir } = await job('failed');
    await run({ usedPct: 40 });
    const found4 = await present(dir, REGENERABLE);
    assert.deepEqual(found4, REGENERABLE);
  });

  it('only lists them in a dry run', async () => {
    const { dir } = await job('failed');
    const report = await run({ apply: false });
    const found5 = await present(dir, REGENERABLE);
    assert.deepEqual(found5, REGENERABLE);
    const listed = report.actions.filter(
      action => action.what === 'dependencies'
    );
    assert.equal(listed.length, REGENERABLE.length - 1);
  });

  it('waits until a worktree sat idle', async () => {
    const { dir } = await job('failed');
    await age(dir, now - HOUR);
    await run();
    const found6 = await present(dir, REGENERABLE);
    assert.deepEqual(found6, REGENERABLE);
    await run({ usedPct: 95 });
    const found7 = await present(dir, REGENERABLE);
    assert.deepEqual(found7, []);
  });

  for (const state of ['queued', 'leased', 'running']) {
    it(`never touches a ${state} job's worktree`, async () => {
      const { dir } = await job(state);
      await run({ usedPct: 99 });
      const found8 = await present(dir, REGENERABLE);
      assert.deepEqual(found8, REGENERABLE);
    });
  }

  it('never touches the worktree of a job this node still tracks', async () => {
    const { id, dir } = await job('failed');
    await put(dirname(stateFile(t.paths, id)), { [`${id}.json`]: '{}' });
    await run({ usedPct: 99 });
    const found9 = await present(dir, REGENERABLE);
    assert.deepEqual(found9, REGENERABLE);
  });

  it('keeps the worktree of a job that waits for somebody', async () => {
    const waiting = await job('parked');
    const asked = await job('parked');
    await t.store.run(
      'INSERT INTO job_waits (job_id, kind, ref, created_at) VALUES (?, ?, ?, ?)',
      [waiting.id, 'runner', 'ap_1', now]
    );
    await t.services.approvals.create({
      kind: 'action',
      summary: 'May I?',
      jobId: asked.id,
      requestedBy: 'agent',
    });
    await run({ usedPct: 99 });
    for (const { dir } of [waiting, asked]) {
      const found10 = await present(dir, REGENERABLE);
      assert.deepEqual(found10, REGENERABLE);
    }
  });

  it('keeps the worktrees that the merge queue holds', async () => {
    const source = await job('succeeded');
    const check = await job('failed');
    const gone = await job('succeeded');
    await t.services.kv.set(QUEUE_NAMESPACE, 'queue:x', {
      entries: [
        { id: source.id, state: 'checking', checks: [check.id] },
        { id: gone.id, state: 'landed' },
      ],
    });
    await run({ usedPct: 99 });
    const found11 = await present(source.dir, REGENERABLE);
    assert.deepEqual(found11, REGENERABLE);
    const found12 = await present(check.dir, REGENERABLE);
    assert.deepEqual(found12, REGENERABLE);
    const found13 = await present(gone.dir, REGENERABLE);
    assert.deepEqual(found13, []);
  });

  it('keeps a locked worktree', async () => {
    const { dir } = await job('failed');
    await git(['-C', repo, 'worktree', 'lock', dir]);
    await run({ usedPct: 99 });
    const found14 = await present(dir, REGENERABLE);
    assert.deepEqual(found14, REGENERABLE);
  });

  it('leaves the worktree of a job that the executor has in hand', async () => {
    const { registerWorktreeUser, reclaiming } =
      await import('#executor/worktree-use.mjs');
    const held = await job('failed');
    const free = await job('failed');
    registerWorktreeUser(t.paths.home, id => id === held.id);
    await run({ usedPct: 99 });
    const found15 = await present(held.dir, REGENERABLE);
    assert.deepEqual(found15, REGENERABLE);
    const found16 = await present(free.dir, REGENERABLE);
    assert.deepEqual(found16, []);
    assert.equal(reclaiming(free.id), undefined);
  });

  it('frees many folders of one name as one action', async () => {
    const files = Object.fromEntries(
      Array.from({ length: 30 }, (_, at) => [`p${at}/__pycache__/a.pyc`, 'x'])
    );
    const { dir } = await job('failed', { ...files, 'notes.txt': 'dirty' });
    const report = await run({ usedPct: 99 });
    const freed = report.actions.filter(
      action => action.what === 'dependencies'
    );
    assert.equal(freed.length, 1);
    assert.equal(freed[0].path, dir);
    assert.match(freed[0].note, /^30 __pycache__ folders/);
    assert.equal(freed[0].bytes >= 30, true);
    const left = await present(dir, Object.keys(files));
    assert.deepEqual(left, []);
  });

  it('never follows a link out of the worktree', async () => {
    const outside = join(t.paths.home, 'outside');
    await put(outside, { 'keep.txt': 'theirs', 'deep/keep.txt': 'theirs' });
    const { dir } = await job('failed', {
      'node_modules/dep/index.js': 'x',
      'notes.txt': 'dirty',
      'packages/a/package.json': '{}',
    });
    await symlink(outside, join(dir, 'node_modules', 'linked'));
    await symlink(outside, join(dir, 'packages', 'a', 'node_modules'));
    await age(dir, now - 2 * DAY);

    await run({ usedPct: 99 });

    const found17 = await exists(join(dir, 'node_modules'));
    assert.equal(found17, false);
    const found18 = await exists(join(dir, 'packages/a/node_modules'));
    assert.equal(found18, true);
    const found19 = await exists(join(outside, 'keep.txt'));
    assert.equal(found19, true);
    const found20 = await exists(join(outside, 'deep/keep.txt'));
    assert.equal(found20, true);
  });

  it('keeps folders of those names that are not only build output', async () => {
    const files = {
      'notes.txt': 'dirty',
      'node_modules/tracked.js': 'staged by hand',
      'node_modules/other.js': 'x',
      'dist/.env': 'TOKEN=only-copy',
      'dist/app.js': 'x',
      'build/clone/.git/HEAD': 'ref: refs/heads/main',
      'packages/a/target/records.csv': 'no Cargo.toml here',
      'packages/a/.venv/notes.md': 'no virtual environment',
      'data/node_modules/x': 'no package.json here',
    };
    const { dir } = await job('failed', files);
    await git(['-C', dir, 'add', '-f', 'node_modules/tracked.js']);
    await age(dir, now - 2 * DAY);

    const report = await run({ usedPct: 99 });

    const paths = Object.keys(files);
    const found21 = await present(dir, paths);
    assert.deepEqual(found21, paths);
    const notes = report.actions
      .filter(action => action.what === 'dependencies')
      .map(action => action.note)
      .join('\n');
    assert.match(notes, /holds a Git repository/);
    assert.match(notes, /\.env/);
  });

  it('keeps build folders that hold a bare Git repository', async () => {
    const { dir } = await job('failed', {
      'notes.txt': 'dirty',
      'build/app.js': 'x',
      'packages/a/package.json': '{}',
      'packages/b/package.json': '{}',
      'packages/b/build/app.js': 'x',
    });
    const nested = join(dir, 'build', 'cache', 'repo.git');
    const atBuildRoot = join(dir, 'packages', 'a', 'build');
    await git(['init', '-q', '--bare', nested]);
    await git(['init', '-q', '--bare', atBuildRoot]);
    await age(dir, now - 2 * DAY);

    const report = await run({ usedPct: 99 });

    const nestedHead = await exists(join(nested, 'HEAD'));
    assert.equal(nestedHead, true, 'the nested bare repository stays');
    const rootHead = await exists(join(atBuildRoot, 'HEAD'));
    assert.equal(rootHead, true, 'the bare repository at the build root stays');
    const ordinaryBuild = await exists(join(dir, 'packages/b/build'));
    assert.equal(ordinaryBuild, false);
    assert.match(
      report.actions.find(action => action.path === join(dir, 'build'))?.note ??
        '',
      /holds a Git repository/
    );
  });

  it('removes build folders where those names are not a repository', async () => {
    const { dir } = await job('failed', {
      'notes.txt': 'dirty',
      'build/HEAD': 'x',
      'build/objects': 'x',
      'build/refs': 'x',
      'packages/a/package.json': '{}',
      'packages/a/build/HEAD/a': 'x',
      'packages/a/build/objects/a': 'x',
      'packages/a/build/refs/a': 'x',
    });
    await age(dir, now - 2 * DAY);

    await run({ usedPct: 99 });

    const left = await present(dir, ['build', 'packages/a/build']);
    assert.deepEqual(left, []);
  });

  it('keeps a bare repository whose markers are links', async () => {
    const { dir } = await job('failed', {
      'notes.txt': 'dirty',
      'build/app.js': 'x',
    });
    const outside = join(t.paths.home, 'store.git');
    await git(['init', '-q', '--bare', outside]);
    const linked = join(dir, 'build', 'linked.git');
    await mkdir(linked);
    await symlink('refs/heads/main', join(linked, 'HEAD'));
    await symlink(join(outside, 'objects'), join(linked, 'objects'));
    await symlink(join(outside, 'refs'), join(linked, 'refs'));
    await git(['--git-dir', linked, 'rev-parse', '--git-dir']);
    await age(dir, now - 2 * DAY);

    await run({ usedPct: 99 });

    const found = await exists(join(dir, 'build', 'app.js'));
    assert.equal(found, true);
  });

  it('keeps a bare repository that names its common folder', async () => {
    const { dir } = await job('failed', {
      'notes.txt': 'dirty',
      'packages/a/package.json': '{}',
      'packages/a/build/HEAD': 'ref: refs/heads/main\n',
      'packages/a/build/commondir': '/nonexistent\n',
    });
    const gitDir = join(dir, 'build', 'repo');
    const common = join(dir, 'build', 'store');
    await git(['init', '-q', '--bare', common]);
    await mkdir(gitDir);
    await rename(join(common, 'HEAD'), join(gitDir, 'HEAD'));
    await writeFile(join(gitDir, 'commondir'), '../store\n');
    await git(['--git-dir', gitDir, 'rev-parse', '--git-dir']);
    await age(dir, now - 2 * DAY);

    await run({ usedPct: 99 });

    const kept = ['build/repo/HEAD', 'build/store/objects', 'packages/a/build'];
    const left = await present(dir, kept);
    assert.deepEqual(left, kept);
  });

  it('says nothing of an empty folder, which has nothing to free', async () => {
    const { dir } = await job('failed', { 'notes.txt': 'dirty' });
    await mkdir(join(dir, '__pycache__'));
    await age(dir, now - 2 * DAY);
    const report = await run({ usedPct: 99 });
    assert.deepEqual(
      report.actions.filter(action => action.what === 'dependencies'),
      []
    );
  });

  it('keeps a folder that HEAD has files in, even once unstaged', async () => {
    const { dir } = await job('failed', {
      'node_modules/dep/index.js': 'x',
      'notes.txt': 'dirty',
    });
    await git(['-C', dir, 'rm', '-q', '--cached', 'src/main.js']);
    await put(dir, {
      '.gitignore': `${IGNORED}\nsrc/`,
      'src/package.json': '{}',
    });
    await age(dir, now - 2 * DAY);
    await run({ usedPct: 99 });
    const found22 = await exists(join(dir, 'src/main.js'));
    assert.equal(found22, true);
    const found23 = await readFile(join(dir, 'notes.txt'), 'utf8');
    assert.equal(found23, 'dirty');
  });
});
