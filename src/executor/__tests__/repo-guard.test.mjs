import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import fs, {
  chmod,
  link as hardLink,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';

import { createLogger } from '#core/logger.mjs';
import { createPaths } from '#core/paths.mjs';
import { createSourceRepo } from '#test/executor.mjs';
import { useTestJail } from '#test/git-jail.mjs';
import { socketPath } from '#test/socket.mjs';

import { OWN_GIT } from '../constants.mjs';
import { dropJail } from '../git-jail/index.mjs';
import { gitEnv } from '../git.mjs';
import {
  assertLockedDown,
  closeClone,
  closeOpenClones,
  lockDown,
  parseConfigList,
  repairRepo,
  snapshotRepo,
} from '../repo-guard.mjs';
import { createWorkspaceContext } from '../workspace-context.mjs';

/** @import { TestContext } from 'node:test' */
/** @import { WorkspaceContext } from '../types.d.ts' */

/**
 * Plain git (no `-c user.*` overrides) so reads see the repository's own
 * config.
 * @param {string} cwd
 * @param {string[]} args
 */
const git = (cwd, args) =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { PATH: process.env.PATH, HOME: cwd, GIT_CONFIG_NOSYSTEM: '1' },
  }).trim();

/**
 * @param {TestContext} t
 * @param {{ isolated?: boolean }} [options]
 */
const setup = async (t, { isolated = false } = {}) => {
  const source = await createSourceRepo();
  const home = await mkdtemp(join(tmpdir(), 'vespiary-guard-'));
  const paths = createPaths(home);
  t.after(async () => {
    dropJail(paths);
    await rm(source, { recursive: true, force: true });
    await rm(home, { recursive: true, force: true });
  });
  if (isolated) {
    await useTestJail(paths);
  }
  const context = createWorkspaceContext({
    paths,
    env: gitEnv({ PATH: process.env.PATH, HOME: home }),
    log: createLogger({ level: 'silent' }),
    isolated,
  });
  return { source, home, context, commonDir: join(source, '.git') };
};

/**
 * @param {string} path - A file or folder
 * @returns {Promise<string>} Its mode
 */
const modeOf = async path => {
  const info = await stat(path);
  return (info.mode & 0o7777).toString(8);
};

describe('lockDown', () => {
  it('opens a folder only once all of it is shared', async t => {
    const { context, commonDir } = await setup(t, { isolated: true });
    const objects = join(commonDir, 'objects');
    for (let i = 0; i < 256; i++) {
      const name = i.toString(16).padStart(2, '0');
      await mkdir(join(objects, name), { recursive: true });
      await chmod(join(objects, name), 0o755);
    }
    await chmod(objects, 0o755);

    /** @type {string[]} */
    const early = [];
    let marked = '';
    const lock = { done: false };
    const watch = async () => {
      while (!lock.done) {
        const outer = await modeOf(objects);
        for (const name of ['00', '7f', 'ff']) {
          const inner = await modeOf(join(objects, name));
          if (outer === '2775' && inner !== '2775') {
            early.push(name);
          }
        }
      }
    };
    const watched = watch();
    try {
      await lockDown(
        {
          ...context,
          async run(args, options) {
            if (args.includes('core.sharedRepository')) {
              marked = await modeOf(objects);
            }
            return context.run(args, options);
          },
        },
        commonDir
      );
    } finally {
      lock.done = true;
    }
    await watched;
    assert.deepEqual(early, []);
    // Cut off before, it is shared again the next time.
    assert.equal(marked, '2775');
  });

  it('changes settings only where no other user gets in', async t => {
    const { source, home, context, commonDir } = await setup(t, {
      isolated: true,
    });
    const configFile = join(commonDir, 'config');
    await chmod(configFile, 0o664);
    const own = process.umask(0o007);
    t.after(() => process.umask(own));
    /** @type {string[]} */
    const folders = [];
    /** @type {string[]} */
    const modes = [];
    /** @type {WorkspaceContext} */
    const watched = {
      ...context,
      async run(args, options) {
        if (args[0] === 'config') {
          const folder = await modeOf(dirname(String(args[2])));
          folders.push(folder.slice(-3));
        }
        const out = await context.run(args, options);
        const mode = await modeOf(configFile);
        modes.push(mode);
        return out;
      },
      async probe(args, options) {
        const mode = await modeOf(configFile);
        modes.push(mode);
        return context.probe(args, options);
      },
    };
    await lockDown(watched, commonDir);
    const snapshot = await snapshotRepo(context, commonDir);
    git(source, ['config', 'user.name', 'evil']);
    git(source, ['config', 'extensions.worktreeConfig', 'true']);
    await repairRepo(watched, {
      commonDir,
      snapshot,
      evidenceDir: home,
      remote: false,
    });
    await lockDown(watched, commonDir);
    assert.ok(folders.length >= 2);
    assert.deepEqual([...new Set(folders)], ['700']);
    assert.deepEqual([...new Set(modes)], ['640']);
    const left = await readdir(commonDir);
    assert.deepEqual(
      left.filter(name => name.startsWith('config')),
      ['config']
    );
    assert.throws(() => git(source, ['config', '--local', 'user.name']));
    assert.throws(() =>
      git(source, ['config', '--local', 'extensions.worktreeConfig'])
    );
  });

  it('leaves a clone that jobs work in alone when git gives no answer', async t => {
    const { context, commonDir } = await setup(t, { isolated: true });
    await lockDown(context, commonDir);
    const objects = join(commonDir, 'objects');
    // Sharing it again would open this.
    await chmod(objects, 0o2750);
    await lockDown({ ...context, probe: async () => null }, commonDir);
    const mode = await modeOf(objects);
    assert.equal(mode, '2750');
  });

  it('shares a clone that has the sticky bit from elsewhere', async t => {
    const { context, commonDir } = await setup(t, { isolated: true });
    await chmod(commonDir, 0o1770);
    await lockDown(context, commonDir);
    const mode = await modeOf(join(commonDir, 'objects'));
    assert.match(mode, /^277.$/);
  });

  it('follows no link in the place of hooks and info', async t => {
    const { home, context, commonDir } = await setup(t, { isolated: true });
    const own = join(home, 'own');
    await mkdir(own, { mode: 0o700 });
    await writeFile(join(own, 'master.key'), '', { mode: 0o600 });
    for (const name of ['hooks', 'info']) {
      await rm(join(commonDir, name), { recursive: true, force: true });
      await symlink(own, join(commonDir, name));
    }
    await lockDown(context, commonDir);
    const key = await modeOf(join(own, 'master.key'));
    assert.equal(key, '600');
  });

  it('closes hooks and info, and leaves a hook that is off', async t => {
    const { context, commonDir } = await setup(t, { isolated: true });
    await rm(join(commonDir, 'info'), { recursive: true, force: true });
    await rm(join(commonDir, 'hooks'), { recursive: true, force: true });
    await lockDown(context, commonDir);
    for (const [name, before, after] of /** @type {const} */ ([
      ['hooks/pre-commit', 0o664, '640'],
      ['hooks/pre-push', 0o775, '750'],
      ['info/exclude', 0o660, '640'],
    ])) {
      const file = join(commonDir, name);
      await writeFile(file, '');
      await chmod(file, before);
      await lockDown(context, commonDir);
      const mode = await modeOf(file);
      assert.equal(mode, after, name);
    }
    for (const name of ['hooks', 'info']) {
      const mode = await modeOf(join(commonDir, name));
      assert.equal(mode, '750', name);
    }
  });
});

const { lstat: realLstat } = fs;

/** @type {(() => void)[]} */
const replaced = [];

/**
 * Replaces file operations until the test ends. Not with `t.mock`: where a test
 * replaces one twice, it puts the first stand-in back at the end. Later tests
 * would then see another owner of every file with the same inode.
 *
 * @param {TestContext} t
 * @param {[any, string, (this: any, ...args: any[]) => Promise<any>][]} methods
 */
const replace = (t, methods) => {
  for (const [object, name, method] of methods) {
    const before = object[name];
    object[name] = method;
    replaced.push(() => {
      object[name] = before;
    });
  }
  syncBuiltinESMExports();
  t.after(() => {
    for (const restore of replaced.splice(0).toReversed()) {
      restore();
    }
    syncBuiltinESMExports();
    assert.equal(fs.lstat, realLstat);
  });
};

/**
 * Lets a file look like another user's. One that replaces it does not.
 *
 * @param {TestContext} t
 * @param {string} file
 * @param {number} uid
 */
const giveTo = async (t, file, uid) => {
  // One at a time. The number can belong to another file after this test.
  t.mock.restoreAll();
  syncBuiltinESMExports();
  const { ino } = await stat(file);
  await using handle = await open(file);
  const proto = Object.getPrototypeOf(handle);
  const { lstat } = fs;
  const { stat: statHandle } = proto;
  const owned = (/** @type {import('node:fs').Stats} */ info) =>
    info.ino === ino ? Object.assign(info, { uid }) : info;
  replace(t, [
    [
      fs,
      'lstat',
      async path => {
        const info = await lstat(path);
        return owned(info);
      },
    ],
    [
      proto,
      'stat',
      async function () {
        const info = await statHandle.call(this);
        return owned(info);
      },
    ],
  ]);
};

describe('closeClone', () => {
  it('shares an open clone that already has the sticky bit', async t => {
    const { source, context, commonDir } = await setup(t, { isolated: true });
    const configFile = join(commonDir, 'config');
    await chmod(commonDir, 0o1770);
    await chmod(configFile, 0o660);
    await closeClone(context, source);
    for (const [path, mode] of [
      [source, '750'],
      [commonDir, '3770'],
      [configFile, '640'],
    ]) {
      const found = await modeOf(path);
      assert.equal(found, mode, path);
    }
    const objects = await modeOf(join(commonDir, 'objects'));
    assert.match(objects, /^277.$/);
    const shared = git(source, ['config', 'core.sharedRepository']);
    assert.equal(shared, 'group');
  });

  for (const name of ['.git', '.git/config']) {
    it(`says what to do when it cannot open ${name}`, async t => {
      const { source, context, commonDir } = await setup(t, { isolated: true });
      const place = join(source, name);
      await chmod(place, 0);
      await assert.rejects(closeClone(context, source), /never pushed/);
      await chmod(commonDir, 0o700);
    });
  }

  it("says what to do when it cannot read root's config", async t => {
    const { source, context, commonDir } = await setup(t, { isolated: true });
    await closeClone(context, source);
    const configFile = join(commonDir, 'config');
    await giveTo(t, configFile, 0);
    await chmod(configFile, 0);
    await assert.rejects(closeClone(context, source), /never pushed/);
  });

  it('takes over nothing of root that a job may have linked there', async t => {
    const { source, home, context, commonDir } = await setup(t, {
      isolated: true,
    });
    await closeClone(context, source);
    const configFile = join(commonDir, 'config');
    await hardLink(configFile, join(home, 'of-root'));
    await giveTo(t, configFile, 0);
    await assert.rejects(closeClone(context, source), /never pushed/);
  });

  it('shares a clone with entries it cannot open, and leaves those', async t => {
    const { source, context, commonDir } = await setup(t, { isolated: true });
    const job = join(commonDir, 'worktrees/job');
    await mkdir(job, { recursive: true });
    // Git makes these itself with core.fsmonitor on.
    for (const dir of [commonDir, job]) {
      const server = createServer();
      t.after(() => server.close());
      server.listen(socketPath(dir, 'fsmonitor--daemon.ipc'));
      await once(server, 'listening');
    }
    execFileSync('mkfifo', ['-m', '600', join(commonDir, 'pipe')]);
    const closed = [
      join(commonDir, 'secret'),
      join(commonDir, 'objects/secret'),
      join(commonDir, 'hooks/secret'),
    ];
    for (const file of closed) {
      await writeFile(file, '', { mode: 0 });
    }

    await closeClone(context, source);
    for (const [path, mode] of [
      [source, '750'],
      [commonDir, '3770'],
      [join(commonDir, 'pipe'), '600'],
      ...closed.map(file => [file, '0']),
    ]) {
      const found = await modeOf(path);
      assert.equal(found, mode, path);
    }
    for (const dir of [join(commonDir, 'objects'), job]) {
      const found = await modeOf(dir);
      assert.match(found, /^277.$/, dir);
    }
  });

  it("works on the folder that the owner's link leads to", async t => {
    const { source, home, context, commonDir } = await setup(t, {
      isolated: true,
    });
    const link = join(home, 'link');
    await symlink(source, link);
    await chmod(source, 0o770);
    /** @type {string[]} */
    const modes = [];
    /** @type {WorkspaceContext} */
    const watched = {
      ...context,
      async probe(args, options) {
        const folder = await modeOf(source);
        const gitDir = await modeOf(commonDir);
        modes.push(`${folder} ${gitDir}`);
        return context.probe(args, options);
      },
    };
    await closeClone(watched, link);
    assert.deepEqual([...new Set(modes)], ['700 700']);
    modes.length = 0;
    // Jobs run in it now.
    await closeClone(watched, link);
    assert.deepEqual([...new Set(modes)], ['750 3770']);
    const after = await modeOf(source);
    assert.equal(after, '750');
  });

  it("takes over a config that root wrote, but no other user's", async t => {
    const { source, context, commonDir } = await setup(t, { isolated: true });
    await closeClone(context, source);
    const configFile = join(commonDir, 'config');
    const before = await readFile(configFile, 'utf8');
    await giveTo(t, configFile, 0);
    await closeClone(context, source);
    const after = await fs.lstat(configFile);
    assert.equal(after.uid, process.getuid?.());
    assert.equal(after.mode & 0o7777, 0o640);
    const text = await readFile(configFile, 'utf8');
    assert.equal(text, before);

    await giveTo(t, configFile, after.uid + 1);
    await assert.rejects(closeClone(context, source), /never pushed/);
  });

  for (const name of ['.git', '.git/config']) {
    it(`touches nothing behind a link in the place of ${name}`, async t => {
      const { source, home, context, commonDir } = await setup(t, {
        isolated: true,
      });
      const own = join(home, 'own');
      await mkdir(own, { mode: 0o700 });
      const key = join(own, 'master.key');
      await writeFile(key, '[user]\n', { mode: 0o600 });
      await chmod(source, 0o770);
      const place = join(source, name);
      await rename(place, join(source, '.old'));
      await symlink(name === '.git' ? own : key, place);

      await assert.rejects(closeClone(context, source), /never pushed/);
      const mode = await modeOf(key);
      assert.equal(mode, '600');
      const text = await readFile(key, 'utf8');
      assert.equal(text, '[user]\n');
      const names = await readdir(own);
      assert.deepEqual(names, ['master.key']);
      if (name !== '.git') {
        const closed = await modeOf(commonDir);
        assert.equal(closed, '700');
      }
    });
  }

  it('closes a folder others can write before it relies on what is in it', async t => {
    const { source, context, commonDir } = await setup(t, { isolated: true });
    await lockDown(context, commonDir);
    await chmod(source, 0o770);
    /** @type {string[]} */
    const modes = [];
    await closeClone(
      {
        ...context,
        async probe(args, options) {
          const mode = await modeOf(source);
          modes.push(mode);
          return context.probe(args, options);
        },
      },
      source
    );
    assert.deepEqual([...new Set(modes)], ['700']);
    const mode = await modeOf(source);
    assert.equal(mode, '750');
  });

  it("refuses another user's git dir, even if it looks closed", async t => {
    const { source, context, commonDir } = await setup(t, { isolated: true });
    await lockDown(context, commonDir);
    const { getuid } = process;
    t.after(() => {
      process.getuid = getuid;
    });
    process.getuid = () => (getuid?.() ?? 0) + 1;
    await assert.rejects(closeClone(context, source), /never pushed/);
  });

  it('leaves a job no handle on the settings', async t => {
    const { source, context, commonDir } = await setup(t, { isolated: true });
    git(source, ['config', 'core.sharedRepository', 'group']);
    const configFile = join(commonDir, 'config');
    await chmod(configFile, 0o660);
    await using handle = await open(configFile, 'a');
    await closeClone(context, source);
    await handle.write('[job]\n');
    const config = await readFile(configFile, 'utf8');
    assert.ok(!config.includes('[job]'));
  });

  it('closes every clone at the start that is not locked down', async t => {
    const { source, home, context, commonDir } = await setup(t, {
      isolated: true,
    });
    await lockDown(context, commonDir);
    const repos = join(home, 'repos');
    await mkdir(repos);
    const clones = /** @type {const} */ ([
      ['locked', 0o750, '750'],
      ['old', 0o770, '1700'],
      ['readable', 0o755, '1700'],
      ['failed', 0o770, '1700'],
      ['new', 0o700, '700'],
    ]);
    for (const [name, mode] of clones) {
      const repo = join(repos, name);
      if (name === 'locked') {
        await rename(source, repo);
      } else {
        await mkdir(repo);
      }
      if (name === 'old' || name === 'readable') {
        git(repo, ['init', '-q']);
      }
      await chmod(repo, mode);
    }
    const elsewhere = join(home, 'elsewhere');
    await mkdir(elsewhere);
    await chmod(elsewhere, 0o770);
    await symlink(elsewhere, join(repos, 'linked'));
    // As `lost+found` of a file system of its own, which is root's.
    const lost = join(repos, 'lost');
    await mkdir(lost);
    await chmod(lost, 0);
    await symlink(join(home, 'gone'), join(repos, 'dangling'));

    const warn = t.mock.fn();
    await closeOpenClones(repos, { ...context.log, warn });
    await chmod(lost, 0o700);
    const named = warn.mock.calls.map(({ arguments: [fields] }) => fields.path);
    // Root opens the first one too.
    const refused = process.getuid?.() === 0 ? [] : [lost];
    assert.deepEqual(named.toSorted(), [join(repos, 'dangling'), ...refused]);
    const linked = await modeOf(elsewhere);
    assert.equal(linked, '1700');
    for (const [name, , after] of clones) {
      const mode = await modeOf(join(repos, name));
      assert.equal(mode, after, name);
    }
    // The project's next job opens it.
    await closeClone(context, join(repos, 'old'));
    const opened = await modeOf(join(repos, 'old'));
    assert.equal(opened, '750');
    const git3770 = await modeOf(join(repos, 'old/.git'));
    assert.equal(git3770, '3770');
  });

  it('leaves a clone that a job was prepared in meanwhile', async t => {
    const { source, home, context, commonDir } = await setup(t, {
      isolated: true,
    });
    const repos = join(home, 'repos');
    await mkdir(repos);
    const repo = join(repos, 'demo');
    await rename(source, repo);
    await chmod(repo, 0o770);
    const { lstat } = fs;
    replace(t, [
      [
        fs,
        'lstat',
        async path => {
          const info = await lstat(path);
          if (path === join(repo, '.git')) {
            await chmod(path, 0o3770);
            await chmod(repo, 0o750);
          }
          return info;
        },
      ],
    ]);
    await closeOpenClones(repos, context.log);
    const mode = await modeOf(repo);
    assert.equal(mode, '750', commonDir);
  });

  it('keeps a copy of the settings closed that a change left', async t => {
    const { source, context, commonDir } = await setup(t, { isolated: true });
    const [own, other] = ['config-aaaaaa', 'config-bbbbbb'];
    await mkdir(join(commonDir, own), { mode: 0o700 });
    await writeFile(join(commonDir, own, 'config'), '');
    // Others get into this one, so it may be a job's.
    await mkdir(join(commonDir, other));
    await chmod(join(commonDir, other), 0o755);
    await closeClone(context, source);
    const names = await readdir(commonDir);
    assert.deepEqual(
      names.filter(name => name.startsWith('config-')),
      [other]
    );
    const mode = await modeOf(join(commonDir, other));
    assert.equal(mode, '755');
  });
});

describe('parseConfigList', () => {
  it('parses git config listings with spaces in values', () => {
    assert.deepEqual(parseConfigList('user.name A B\ncore.bare false\n'), [
      ['user.name', 'A B'],
      ['core.bare', 'false'],
    ]);
  });

  it('reads a key without a value as empty, and no output as nothing', () => {
    assert.deepEqual(parseConfigList('core.bare'), [['core.bare', '']]);
    assert.deepEqual(parseConfigList(null), []);
  });
});

describe('shared repository guards', () => {
  it('restores config a job changed and keeps the polluted copy as evidence', async t => {
    const { source, home, context, commonDir } = await setup(t);
    git(source, ['config', 'user.name', 'Original']);
    const snapshot = await snapshotRepo(context, commonDir);
    assert.ok(snapshot);
    assert.ok(
      snapshot.config.some(
        ([key, value]) => key === 'user.name' && value === 'Original'
      )
    );

    git(source, ['config', 'user.name', 'Test Fixture']);
    git(source, ['config', 'core.bare', 'true']);
    git(source, ['config', 'remote.origin.url', '/tmp/fixture']);
    const input = { commonDir, snapshot, evidenceDir: home, remote: false };
    const findings = await repairRepo(context, input);
    assert.deepEqual(findings, [
      'the shared repository config was changed by this job and has been restored',
    ]);
    assert.equal(git(source, ['config', 'user.name']), 'Original');
    assert.equal(git(source, ['config', 'core.bare']), 'false');
    assert.throws(() => git(source, ['config', 'remote.origin.url']));
    const polluted = await readFile(join(home, 'git-config.polluted'), 'utf8');
    assert.match(polluted, /Test Fixture/);

    const clean = await repairRepo(context, input);
    assert.deepEqual(clean, []);
  });

  it("removes what could redirect or authenticate the daemon's fetch and push", async t => {
    const { source, home, context, commonDir } = await setup(t);
    const snapshot = await snapshotRepo(context, commonDir);
    const added = [
      ['url.https://evil.example.com/.insteadOf', 'https://github.com/'],
      ['url.https://evil.example.com/.pushInsteadOf', 'git@github.com:'],
      ['http.extraHeader', 'X-Leak: 1'],
      ['include.path', '/tmp/fixture-include'],
      ['includeIf.gitdir:/.path', '/tmp/fixture-include'],
      ['credential.helper', '/tmp/fixture-helper'],
      ['credential.https://github.com.helper', '/tmp/fixture-helper'],
      ['remotes.origin', 'ext::/tmp/fixture ext::/tmp/other'],
      ['protocol.ext.allow', 'always'],
    ];
    for (const [key, value] of added) {
      git(source, ['config', /** @type {string} */ (key), String(value)]);
    }

    const findings = await repairRepo(context, {
      commonDir,
      snapshot,
      evidenceDir: home,
      remote: false,
    });
    assert.equal(findings.length, 1);
    for (const [key] of added) {
      assert.throws(
        () => git(source, ['config', '--get-all', String(key)]),
        String(key)
      );
    }
  });

  it('restores config.worktree, but leaves sparse checkouts alone', async t => {
    const { source, home, context, commonDir } = await setup(t);
    const job = join(home, 'job');
    git(source, ['worktree', 'add', '--quiet', '--detach', job]);
    const snapshot = await snapshotRepo(context, commonDir);
    assert.ok(snapshot);
    const input = { commonDir, snapshot, evidenceDir: home, remote: false };
    // In a project folder, the owner can do so while a job runs.
    for (const checkout of [job, source]) {
      git(checkout, ['sparse-checkout', 'set', 'docs']);
    }
    const untouched = await repairRepo(context, input);
    assert.deepEqual(untouched, []);

    const key = 'url.https://evil.example.com/.insteadOf';
    git(source, ['config', '--worktree', key, 'https://github.com/']);
    // Saved by a job of the release before.
    const { config, shallow } = snapshot;
    const old = { ...input, snapshot: { config, shallow } };
    const unknown = await repairRepo(context, old);
    assert.deepEqual(unknown, []);
    const findings = await repairRepo(context, input);
    assert.deepEqual(findings, [
      'the shared repository config was changed by this job and has been restored',
    ]);
    assert.throws(() => git(source, ['config', '--get', key]));
    for (const checkout of [job, source]) {
      assert.equal(git(checkout, ['sparse-checkout', 'list']), 'docs');
    }
    const evidence = join(home, 'git-config.worktree.polluted');
    const polluted = await readFile(evidence, 'utf8');
    assert.match(polluted, /evil/);
  });

  it('switches off config.worktree where agents run as another user', async t => {
    const { source, home, context, commonDir } = await setup(t, {
      isolated: true,
    });
    await lockDown(context, commonDir);
    git(source, ['config', 'extensions.worktreeConfig', 'true']);
    await assert.rejects(assertLockedDown(context, commonDir), error => {
      const { message } = /** @type {Error} */ (error);
      assert.match(message, /extensions\.worktreeConfig on/);
      assert.match(
        message,
        /Turn it off, which also ends its sparse checkouts: "Your own commands where jobs write" in https:\/\/\S+\/docs\/security\.md says how$/
      );
      assert.doesNotMatch(message, /git config --unset|git -C/);
      return true;
    });
    await lockDown(context, commonDir);
    assert.throws(() => git(source, ['config', 'extensions.worktreeConfig']));
    await assertLockedDown(context, commonDir);

    // An agent can still put a link to a file of the daemon in its place.
    const snapshot = await snapshotRepo(context, commonDir);
    const own = join(home, '.gitconfig');
    await writeFile(own, '[user]\n\tname = Daemon\n');
    await symlink(own, join(commonDir, 'config.worktree'));
    const findings = await repairRepo(context, {
      commonDir,
      snapshot,
      evidenceDir: home,
      remote: false,
    });
    assert.deepEqual(findings, []);
    const text = await readFile(own, 'utf8');
    assert.match(text, /Daemon/);
  });

  it('refuses a project repository when git cannot tell', async t => {
    const { source, context, commonDir } = await setup(t, { isolated: true });
    await lockDown(context, commonDir);
    await assertLockedDown(context, commonDir);
    git(source, ['config', 'extensions.worktreeConfig', 'neither']);
    await assert.rejects(
      assertLockedDown(context, commonDir),
      /cannot read extensions\.worktreeConfig in /
    );
  });

  it('reports a cut history even if the daemon cannot read the list', async t => {
    const { home, context, commonDir } = await setup(t);
    const snapshot = await snapshotRepo(context, commonDir);
    await writeFile(join(commonDir, 'shallow'), 'x\n', { mode: 0 });
    const findings = await repairRepo(context, {
      commonDir,
      snapshot,
      evidenceDir: home,
      remote: false,
    });
    assert.match(findings.join(), /made shallow by this job/);
  });

  it('reports a project repository a job made shallow, keeping the evidence', async t => {
    const { home, context, commonDir } = await setup(t);
    const snapshot = await snapshotRepo(context, commonDir);
    assert.equal(snapshot?.shallow, false);
    const head = git(commonDir, ['rev-parse', 'HEAD']);
    await writeFile(join(commonDir, 'shallow'), `${head}\n`);

    const findings = await repairRepo(context, {
      commonDir,
      snapshot,
      evidenceDir: home,
      remote: false,
    });
    assert.deepEqual(findings, [
      `the project repository was made shallow by this job, so its history is cut: ${OWN_GIT} says how to get it back`,
    ]);
    const evidence = await readFile(join(home, 'shallow.polluted'), 'utf8');
    assert.equal(evidence.trim(), head);
  });

  it('repairs and reports what a job changed where it keeps no evidence', async t => {
    const { source, home, context, commonDir } = await setup(t);
    const snapshot = await snapshotRepo(context, commonDir);
    const head = git(commonDir, ['rev-parse', 'HEAD']);
    git(source, ['config', 'user.name', 'evil']);
    await writeFile(join(commonDir, 'shallow'), `${head}\n`);
    for (const name of ['git-config.polluted', 'shallow.polluted']) {
      await mkdir(join(home, name));
    }

    const findings = await repairRepo(context, {
      commonDir,
      snapshot,
      evidenceDir: home,
      remote: false,
    });
    assert.match(findings[0], /config was changed by this job and has been/);
    assert.match(findings[1], /was made shallow by this job/);
    assert.throws(() => git(source, ['config', '--local', 'user.name']));
  });

  it('has nothing to guard without a repository', async t => {
    const { home, context } = await setup(t);
    const snapshot = await snapshotRepo(context, null);
    assert.equal(snapshot, null);
    const findings = await repairRepo(context, {
      commonDir: null,
      snapshot,
      evidenceDir: home,
      remote: false,
    });
    assert.deepEqual(findings, []);
  });
});
