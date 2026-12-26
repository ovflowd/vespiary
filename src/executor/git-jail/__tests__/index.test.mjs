import assert from 'node:assert/strict';
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import {
  jailHome,
  runInside,
  SECRET,
} from '#executor/__tests__/fixtures/jail-home.mjs';
import { gitTry, runGit } from '#executor/git.mjs';
import { pinnedEnv } from '#executor/workspace-context.mjs';
import { git } from '#test/executor.mjs';

import { dropJail, JailError, jailProblem, useJail } from '../index.mjs';

/** @import {AddressInfo} from 'node:net' */
/**
 * @param {string} text - Output with a name in each line
 * @returns {string[]}
 */
const names = text => text.split('\n').filter(Boolean).toSorted();

describe('what git sees in the jail', () => {
  it('shows the clone and the checkout, and no other file of the home', async t => {
    const h = await jailHome(t);
    if (!h) {
      return;
    }
    await h.prepare('j_neighbour');
    const mine = await h.prepare('j_mine');
    const { stdout } = await runInside(
      h.deps,
      mine,
      `find '${h.home}' -maxdepth 3 -not -path '*/.git/*' -not -path '*/j_mine/*'`
    );
    assert.deepEqual(
      names(stdout).map(path => path.slice(h.home.length)),
      [
        '',
        '/repos',
        '/repos/demo',
        '/repos/demo/.git',
        '/worktrees',
        '/worktrees/demo',
        '/worktrees/demo/j_mine',
      ]
    );
    const found = await runInside(
      h.deps,
      mine,
      `grep -rl '${SECRET}' '${h.home}' /etc /tmp`
    );
    assert.equal(found.stdout, '');
  });

  it('shows programs of the system, a few files of /etc and nothing that runs', async t => {
    const h = await jailHome(t);
    if (!h) {
      return;
    }
    const mine = await h.prepare('j_mine');
    const system = await runInside(
      h.deps,
      mine,
      'for dir in /proc /run /sys /root /srv /opt /mnt /boot; do test ! -e $dir || echo $dir; done; ls -A /etc'
    );
    const known = new Set([
      'gitattributes',
      'group',
      'ld.so.cache',
      'localtime',
      'nsswitch.conf',
      'passwd',
    ]);
    assert.deepEqual(
      names(system.stdout).filter(name => !known.has(name)),
      []
    );
    const alive = await runInside(
      h.deps,
      mine,
      `kill -0 ${process.pid} 2>/dev/null && echo reached; echo $$`
    );
    assert.match(alive.stdout, /^\d{1,2}\n$/);
  });

  it('gives a command without a remote no network', async t => {
    const h = await jailHome(t);
    if (!h) {
      return;
    }
    const mine = await h.prepare('j_mine');
    let connections = 0;
    const server = createServer(socket => {
      connections += 1;
      socket.destroy();
    });
    await new Promise(resolve => {
      server.listen(0, '127.0.0.1', () => resolve(undefined));
    });
    t.after(() => server.close());
    const address = /** @type {AddressInfo} */ (server.address());
    const { stderr } = await runInside(
      h.deps,
      mine,
      `git ls-remote http://127.0.0.1:${address.port}/x`
    );
    assert.match(stderr, /connect|open socket/i);
    assert.equal(connections, 0);
  });

  it('passes on no login, token or socket', async t => {
    const h = await jailHome(t, {
      env: { SSH_AUTH_SOCK: `/${SECRET}/agent`, GIT_ASKPASS: `/${SECRET}/ask` },
    });
    if (!h) {
      return;
    }
    await writeFile(
      join(h.home, '.gitconfig'),
      `[url "https://${SECRET.replaceAll(' ', '-')}@host.test/"]\n\tinsteadOf = https://host.test/\n[http]\n\textraHeader = "${SECRET}"\n[credential]\n\thelper = store\n`
    );
    const mine = await h.prepare('j_mine');
    const env = {
      ...h.deps.env,
      VESPIARY_GIT_PASSWORD: SECRET,
      VESPIARY_TOKEN: SECRET,
      DOCKER_HOST: SECRET,
    };
    const { stdout } = await runInside({ env }, mine, 'env; git config --list');
    assert.doesNotMatch(stdout, /made-up|credential|DOCKER|VESPIARY|AUTH_SOCK/);
    assert.match(stdout, /^HOME=\/tmp$/m);
  });

  it('keeps the config, hooks and attributes of the clone as they are', async t => {
    const h = await jailHome(t);
    if (!h) {
      return;
    }
    const mine = await h.prepare('j_mine');
    const dir = String(mine.commonDir);
    const { stdout } = await runInside(
      h.deps,
      mine,
      `cd '${dir}'; for file in config hooks/post-checkout info/attributes; do { echo x >>$file; } 2>/dev/null && echo $file; done; mv config old 2>/dev/null && echo moved; mv hooks old 2>/dev/null && echo moved; echo x >refs/x && echo refs`
    );
    assert.deepEqual(names(stdout), ['refs']);
  });

  it('makes no setuid files', async t => {
    const h = await jailHome(t);
    if (!h) {
      return;
    }
    const mine = await h.prepare('j_mine');
    await runInside(
      h.deps,
      mine,
      'cp /usr/bin/true a; chmod 4755 a; cp a b; chmod u+s b; mkdir c; install -m 4755 /usr/bin/true d; cp /usr/bin/true e; chmod 755 e'
    );
    for (const name of ['a', 'b', 'd', 'e']) {
      const file = await stat(join(mine.root, name)).catch(() => null);
      assert.equal((file?.mode ?? 0) & 0o4000, 0, name);
    }
    const folder = await stat(join(mine.root, 'c'));
    assert.equal(folder.mode & 0o7777, 0o2770);
  });

  it('ends with its command', async t => {
    const h = await jailHome(t);
    if (!h) {
      return;
    }
    const mine = await h.prepare('j_mine');
    await runInside(
      h.deps,
      mine,
      '(sleep 1; touch late) </dev/null >/dev/null 2>&1 &'
    );
    await delay(2000);
    await assert.rejects(access(join(mine.root, 'late')), { code: 'ENOENT' });
  });
});

describe('links and programs in a checkout', () => {
  it('lead nowhere outside', async t => {
    const h = await jailHome(t);
    if (!h) {
      return;
    }
    const mine = await h.prepare('j_mine');
    const common = String(mine.commonDir);
    const key = join(h.home, 'master.key');
    const options = { cwd: mine.root, env: pinnedEnv(mine, h.deps.env) };

    for (const link of ['objects/info/alternates', 'shallow', 'packed-refs']) {
      await rm(join(common, link), { force: true });
      await symlink(key, join(common, link));
      const { stdout, stderr } = await runGit(['status'], options);
      assert.doesNotMatch(stdout + stderr, /made-up/, link);
      await rm(join(common, link));
    }
    await symlink(h.home, join(mine.root, 'home'));
    const { stdout } = await runGit(['add', '-A'], options);
    assert.equal(stdout, '');
    const home = await readlink(join(mine.root, 'home'));
    assert.equal(home, h.home);
  });

  it('run only inside', async t => {
    const h = await jailHome(t);
    if (!h) {
      return;
    }
    const mine = await h.prepare('j_mine');
    const nested = join(mine.root, 'nested');
    const marker = join(h.home, 'marker');
    await mkdir(nested);
    git(nested, ['init', '-q']);
    git(nested, ['commit', '-q', '--allow-empty', '-m', 'nested']);
    git(mine.root, ['add', 'nested']);
    git(nested, [
      'config',
      'filter.x.clean',
      `touch ran; cat ../../../../master.key; touch ${marker}; cat`,
    ]);
    await writeFile(join(nested, '.gitattributes'), '* filter=x\n');
    await writeFile(join(nested, 'file'), 'text');
    git(nested, ['add', '--intent-to-add', 'file']);
    const options = { cwd: mine.root, env: pinnedEnv(mine, h.deps.env) };
    const { stdout, stderr } = await runGit(['status', '--porcelain'], options);
    assert.doesNotMatch(stdout + stderr, /made-up/);
    await assert.rejects(access(marker), { code: 'ENOENT' });
  });
});

describe('a jail that does not work', () => {
  it('stops git, and no probe takes that for an answer', async t => {
    const h = await jailHome(t, { isolated: false, sandbox: false });
    assert.ok(h);
    const mine = await h.prepare('j_mine');
    const options = { cwd: mine.root, env: pinnedEnv(mine, h.deps.env) };
    const broken = join(h.home, 'broken');
    await writeFile(
      broken,
      '#!/bin/sh\necho "bwrap: setting up uid map: Permission denied" >&2\nexit 1\n',
      { mode: 0o700 }
    );
    for (const [program, reason] of [
      [broken, /Permission denied/],
      [join(h.home, 'nothing'), /nothing is missing/],
    ]) {
      useJail(h.paths, String(program));
      await assert.rejects(gitTry(['rev-parse', 'HEAD'], options), error => {
        assert.ok(error instanceof JailError);
        assert.match(error.message, /** @type {RegExp} */ (reason));
        return true;
      });
      const problem = await jailProblem(h.paths);
      assert.match(String(problem), /** @type {RegExp} */ (reason));
    }
  });

  it('is not left out for a command that does not say what it works on', async t => {
    const h = await jailHome(t, { isolated: false, sandbox: false });
    assert.ok(h);
    const mine = await h.prepare('j_mine');
    useJail(h.paths, join(h.home, 'nothing'));
    const { env } = h.deps;
    const own = await mkdtemp(join(h.home, 'own-'));
    const borrowed = {
      GIT_DIR: own,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: join(String(mine.commonDir), 'objects'),
    };
    for (const [args, options] of /** @type {const} */ ([
      [['cat-file', '-t', 'HEAD'], { cwd: own, env: { ...env, ...borrowed } }],
      [['status'], { cwd: mine.root, env }],
      [['status'], { cwd: h.home, env: { ...env, GIT_DIR: mine.gitDir } }],
      [[`--git-dir=${mine.commonDir}`, 'log'], { cwd: h.home, env }],
      [['clone', h.root, join(mine.root, 'new')], { env }],
    ])) {
      await assert.rejects(
        runGit([...args], /** @type {any} */ (options)),
        /without/,
        args.join(' ')
      );
    }
    dropJail(h.paths);
    const { code } = await runGit(['status'], { cwd: mine.root, env });
    assert.equal(code, 0);
  });

  it('ends a command in time and leaves no lock', async t => {
    const h = await jailHome(t);
    if (!h) {
      return;
    }
    const mine = await h.prepare('j_mine');
    const result = await runInside(h.deps, mine, 'sleep 30', 1000);
    assert.equal(result.code, null);
    assert.equal(result.errorCode, 'ETIMEDOUT');
    assert.equal(result.error, 'timed out after 1000 ms');
    const text = await readFile(join(mine.root, '.git'), 'utf8');
    assert.match(text, /^gitdir: /);
  });
});
