/** @import { Stats } from 'fs' */

import assert from 'node:assert/strict';
import {
  chmod,
  mkdir,
  readFile,
  readlink,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { dirname, join } from 'node:path';
import { describe, it, mock } from 'node:test';

import * as fs from '#core/fs.mjs';
import { createPaths } from '#core/paths.mjs';
import { skipUnless } from '#test/host.mjs';
import { tempDirectory } from '#test/temp.mjs';
import { waitUntil } from '#test/wait.mjs';

/** @import { ModuleContext } from '#src/types.d.ts' */

/** The entries that belong to somebody else: one user cannot make them. */
const planted = new Set();
mock.module('#core/fs.mjs', {
  namedExports: {
    ...fs,
    /**
     * @param {string} path
     * @returns {Promise<Stats | null>}
     */
    lstatOrNull: async path => {
      const info = await fs.lstatOrNull(path);
      if (info && planted.has(path)) {
        info.uid += 1;
      }

      return info;
    },
  },
});

const { foreignNow, stripHomeWrites, takeHomeWrites } =
  await import('../home-writes.mjs');

const skip = skipUnless(process.platform !== 'win32', 'file modes');

/**
 * @param {string} home
 * @param {{ env?: NodeJS.ProcessEnv, projects?: string[], agentUser?: string | null }} [options]
 * @returns {ModuleContext}
 */
const contextOf = (
  home,
  { env = {}, projects = [], agentUser = 'agent' } = {}
) =>
  /** @type {ModuleContext} */ (
    /** @type {unknown} */ ({
      config: { executor: { agentUser } },
      env: { HOME: home, PATH: '/usr/bin', ...env },
      paths: createPaths(home),
      services: {
        projects: {
          list: async () =>
            projects.map(source => ({ sourceKind: 'path', source })),
        },
      },
    })
  );

/**
 * Makes files that everybody can write, in folders that everybody can write.
 *
 * @param {string} home
 * @param {string[]} paths
 */
const makeOpen = async (home, paths) => {
  for (const path of paths) {
    await mkdir(dirname(join(home, path)), { recursive: true });
    await writeFile(join(home, path), path);
    await chmod(join(home, path), 0o775);
    for (let dir = dirname(path); dir !== '.'; dir = dirname(dir)) {
      await chmod(join(home, dir), 0o777);
    }
  }
  await chmod(home, 0o770);
};

/**
 * @param {string} home
 * @param {string[]} paths
 * @returns {Promise<Record<string, string>>} The mode of each, in octal
 */
const modesOf = async (home, paths) => {
  /** @type {Record<string, string>} */
  const modes = {};
  for (const path of paths) {
    const { mode } = await stat(join(home, path));
    modes[path] = (mode & 0o7777).toString(8);
  }

  return modes;
};

/**
 * @param {string[]} paths @param {string} mode
 * @returns {{ [k: string]: string; }}
 */
const all = (paths, mode) =>
  Object.fromEntries(paths.map(path => [path, mode]));

describe("write access to the daemon's home", { skip }, () => {
  it('goes from programs and settings, and nothing else changes', async () => {
    await using temp = await tempDirectory('writes-');
    const home = temp.path;
    const closed = [
      '.local/bin/claude',
      '.local/lib/node_modules/pkg/index.js',
      '.local/share/tool/run',
      '.cache/uv/tool.py',
      '.npm/_cacache/index',
      '.config/git/config',
      '.config/environment.d/a.conf',
      '.docker/config.json',
      '.ssh/config',
      '.gitconfig',
      '.tmux.conf',
      '.a-new-cli/hooks.json',
      'accounts/one/settings.json',
      'orchestrator/CLAUDE.md',
    ];
    const open = [
      'jobs/one/output.jsonl',
      'worktrees/demo/one/a.js',
      'repos/demo/config',
      'sources/pulls/a',
      'notes/a.md',
      '.projects/app/a.js',
    ];
    await makeOpen(home, [...closed, ...open]);
    await makeOpen(home, ['.repos/app.git/HEAD', '.repos/app.git/refs/a']);
    await chmod(join(home, '.repos/app.git'), 0o3770);

    const result = await takeHomeWrites(
      contextOf(home, { projects: [join(home, '.projects/app')] })
    );

    const folders = ['.', '.local', '.npm/_cacache', '.config/git', '.ssh'];
    const files = await modesOf(home, closed);
    assert.deepEqual(files, all(closed, '755'));
    const left = await modesOf(home, open);
    assert.deepEqual(left, all(open, '775'));
    const others = await modesOf(home, [
      ...folders,
      'jobs/one',
      '.projects/app',
      '.repos/app.git',
      '.repos/app.git/refs',
    ]);
    assert.deepEqual(others, {
      ...all(folders, '755'),
      '.': '750',
      'jobs/one': '777',
      '.projects/app': '777',
      '.repos/app.git': '3770',
      '.repos/app.git/refs': '777',
    });
    assert.deepEqual(result?.foreign, []);
    assert.deepEqual(result?.failed, []);
    assert.deepEqual(result?.toJobs, []);

    const again = await takeHomeWrites(contextOf(home));
    assert.deepEqual(
      again?.changed.filter(path => !path.includes('/app')),
      []
    );
  });

  it('goes wherever the environment finds programs, but not in the job folders', async () => {
    await using temp = await tempDirectory('writes-');
    const home = temp.path;
    await makeOpen(home, [
      'tools/bin/one',
      'tools/lib/one.js',
      'tools/notes.md',
      'modules/two.js',
      'src/three/run.sh',
      'worktrees/demo/four',
      'worktrees/demo/bin/five',
      'worktrees/demo/lib/six',
    ]);
    await symlink('tools/bin', join(home, 'bin-link'));
    await symlink('../../src/three/run.sh', join(home, 'tools/bin/three'));
    await symlink('../../worktrees/demo/four', join(home, 'tools/bin/four'));
    await symlink('worktrees/demo', join(home, 'through'));

    const result = await takeHomeWrites(
      contextOf(home, {
        env: {
          PATH: [
            '/usr/bin',
            home,
            join(home, 'bin-link'),
            join(home, 'through/bin'),
          ].join(':'),
          NODE_PATH: join(home, 'modules'),
        },
      })
    );

    const expected = {
      tools: '755',
      'tools/bin/one': '755',
      'tools/lib/one.js': '755',
      'tools/notes.md': '775',
      'modules/two.js': '755',
      src: '755',
      'src/three': '755',
      'src/three/run.sh': '755',
      'worktrees/demo': '777',
      'worktrees/demo/four': '775',
      'worktrees/demo/bin': '777',
      'worktrees/demo/lib/six': '775',
    };
    const modes = await modesOf(home, Object.keys(expected));
    assert.deepEqual(modes, expected);
    assert.deepEqual(result?.toJobs, [
      join(home, 'tools/bin/four'),
      join(home, 'through/bin'),
    ]);
  });

  it('follows no link, and names what belongs to somebody else', async () => {
    await using temp = await tempDirectory('writes-');
    await using outside = await tempDirectory('outside-');
    const home = temp.path;
    await makeOpen(home, ['.claude/theirs/a', '.claude/own']);
    await makeOpen(outside.path, ['settings.json']);
    await symlink(
      join(outside.path, 'settings.json'),
      join(home, '.claude/settings.json')
    );
    await symlink(outside.path, join(home, '.codex'));
    const theirs = join(home, '.claude/theirs');
    planted.add(theirs);

    const result = await takeHomeWrites(contextOf(home));

    const there = await modesOf(outside.path, ['.', 'settings.json']);
    assert.deepEqual(there, { '.': '770', 'settings.json': '775' });
    assert.deepEqual(result?.foreign, [theirs]);
    const modes = await modesOf(home, ['.claude/theirs', '.claude/own']);
    assert.deepEqual(modes, { '.claude/theirs': '777', '.claude/own': '755' });
    const link = await readlink(join(home, '.codex'));
    assert.equal(link, outside.path);
    const kept = await readFile(join(theirs, 'a'), 'utf8');
    assert.equal(kept, '.claude/theirs/a');
  });

  it('keeps what its pass found for the doctor, as long as it is there', async () => {
    await using temp = await tempDirectory('writes-');
    const home = temp.path;
    const ctx = contextOf(home);
    Object.assign(ctx, { log: { error() {}, warn() {} } });
    const before = await foreignNow(ctx);
    assert.equal(before, null, 'before the first pass');

    await stripHomeWrites(ctx);
    const none = await foreignNow(ctx);
    assert.deepEqual(none, [], 'nothing found');

    const names = ['.config/git/ignore', '.config/git/attributes'];
    await makeOpen(home, names);
    const theirs = names.map(name => join(home, name));
    for (const path of theirs) {
      planted.add(path);
    }
    await stripHomeWrites(ctx);
    const found = await foreignNow(ctx);
    // The pass visits a folder in the order the file system lists it.
    assert.deepEqual(found?.toSorted(), theirs.toSorted());

    await rm(theirs[0] ?? '');
    const left = await foreignNow(ctx);
    assert.deepEqual(left, [theirs[1]], 'one is gone');
    planted.delete(theirs[1] ?? '');
    const mine = await foreignNow(ctx);
    assert.deepEqual(mine, [], 'its user owns the last now');
  });

  it('keeps nothing without an agent user', async () => {
    await using temp = await tempDirectory('writes-');
    const ctx = contextOf(temp.path, { agentUser: null });
    await stripHomeWrites(ctx);
    const found = await foreignNow(ctx);
    assert.equal(found, null);
  });

  it('never stops what waits for it', async () => {
    await using temp = await tempDirectory('writes-');
    const ctx = contextOf(temp.path);
    /** @type {string[]} */
    const errors = [];
    Object.assign(ctx, {
      log: {
        error: (/** @type {unknown} */ _, /** @type {string} */ text) =>
          errors.push(text),
      },
    });
    ctx.services.projects.list = () => Promise.reject(new Error('no store'));

    await stripHomeWrites(ctx);

    assert.deepEqual(errors, ["could not look through the daemon's home"]);
  });

  it('goes on in the background in a home that takes long, and says so', async t => {
    await using temp = await tempDirectory('writes-');
    const ctx = contextOf(temp.path);
    /** @type {string[]} */
    const warnings = [];
    Object.assign(ctx, {
      log: {
        warn: (/** @type {unknown} */ _, /** @type {string} */ text) =>
          warnings.push(text),
      },
    });
    const listed = Promise.withResolvers();
    ctx.services.projects.list = () => listed.promise;
    await makeOpen(temp.path, ['.local/bin/claude']);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    syncBuiltinESMExports();

    const waiting = stripHomeWrites(ctx);
    t.mock.timers.tick(10_000);
    await waiting;

    assert.match(String(warnings), /goes on in the background/);
    listed.resolve([]);
    t.mock.timers.reset();
    syncBuiltinESMExports();
    await waitUntil(async () => {
      const modes = await modesOf(temp.path, ['.local/bin/claude']);
      return modes['.local/bin/claude'] === '755';
    });
  });

  it('stays without an agent user', async () => {
    await using temp = await tempDirectory('writes-');
    await makeOpen(temp.path, ['.local/bin/claude']);

    const result = await takeHomeWrites(
      contextOf(temp.path, { agentUser: null })
    );

    assert.equal(result, null);
    const modes = await modesOf(temp.path, ['.local/bin/claude']);
    assert.deepEqual(modes, { '.local/bin/claude': '775' });
  });
});
