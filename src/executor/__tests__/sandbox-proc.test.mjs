import assert from 'node:assert/strict';
import {
  mkdir,
  writeFile,
  readdir,
  readFile,
  stat as fileStat,
} from 'node:fs/promises';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { pathExists } from '#core/file-entry.mjs';
import { runCommand } from '#core/process.mjs';
import { reviewSandbox, reviewSandboxMode } from '#test/bubblewrap.mjs';
import { tempDirectory } from '#test/temp.mjs';

import { restrictWrites, sandboxedCommand } from '../sandbox-probe.mjs';
import { setupInvocation } from '../setup-invocation.mjs';

/** @import { WrapperRun } from '../types.d.ts' */

describe('the sandbox /proc mount', () => {
  it('mounts a fresh /proc in a new PID namespace by default', () => {
    const args = restrictWrites(['/w'], ['true']);
    assert.ok(args.includes('--unshare-pid'));
    assert.deepEqual(
      args.slice(args.indexOf('--proc'), args.indexOf('--proc') + 2),
      ['--proc', '/proc']
    );
  });

  it('mounts review metadata read-only after making scratch writable', () => {
    const paths = ['/scratch/index', '/scratch/export/.git'];
    const args = restrictWrites(['/scratch'], ['true'], {
      readOnly: paths,
    });
    assert.deepEqual(args.slice(args.indexOf('--bind')), [
      '--bind',
      '/scratch',
      '/scratch',
      '--ro-bind',
      paths[0],
      paths[0],
      '--ro-bind',
      paths[1],
      paths[1],
      '--',
      'true',
    ]);
  });

  for (const proc of /** @type {const} */ (['mount', 'empty'])) {
    it(`reaches no process outside, and ends all of its own (${proc})`, async t => {
      const works = await reviewSandboxMode(t, proc);
      if (!works) {
        return;
      }
      await using dir = await tempDirectory('vespiary-pids-');
      const { pid } = process;
      const script = `kill -0 ${pid} 2>/dev/null && echo reached
(sleep 0.5; echo late > "$1/late") &
if test "$2" = mount; then
  read -r self rest < /proc/self/stat && test "$self" = "$$" && echo ok
  read -r _ _ _ _ group _ < /proc/self/stat; echo "$group"
else
  test -d /proc && test ! -e /proc/self && test ! -e /proc/1 && echo ok && echo empty
fi`;
      const result = await runCommand(
        'bwrap',
        restrictWrites(
          [dir.path],
          ['/bin/sh', '-c', script, 'test', dir.path, proc],
          { proc }
        )
      );
      assert.equal(result.code, 0, result.stderr);
      const [said, group] = result.stdout.trim().split('\n');
      assert.equal(said, 'ok', result.stderr);
      assert.match(group, proc === 'mount' ? /^\d+$/ : /^empty$/);
      // 0 stands for a process group outside. A signal to it would leave.
      const stat = await readFile('/proc/self/stat', 'utf8');
      assert.ok(!['0', stat.split(' ')[4]].includes(group), group);
      await delay(1000);
      const late = await pathExists(join(dir.path, 'late'));
      assert.equal(late, false);
    });
  }

  it("ends all of a review's setup before it reports its end", async t => {
    const works = await reviewSandbox(t);
    if (!works) {
      return;
    }
    await using dir = await tempDirectory('vespiary-setup-');
    const cwd = join(dir.path, 'export');
    await mkdir(cwd);
    const run = /** @type {WrapperRun} */ (
      /** @type {unknown} */ ({
        files: { scratch: dir.path },
        hidden: [],
        env: { PATH: process.env.PATH },
        spec: { cwd, review: {} },
      })
    );
    const mark = `600.${process.pid}`;
    const { command, args, env } = await setupInvocation(run, {
      command: `sleep ${mark} > /dev/null 2>&1 & exit 3`,
      reviewInstall: false,
      env: ['PATH'],
      timeoutMs: 10_000,
    });
    const result = await runCommand(command, args, { cwd, env });
    const left = [];
    const processes = await readdir('/proc');
    for (const pid of processes.filter(Number)) {
      const line = await readFile(`/proc/${pid}/cmdline`, 'utf8').catch(
        () => ''
      );
      left.push(...(line.split('\0')[1] === mark ? [pid] : []));
    }
    assert.equal(result.code, 3, result.stderr);
    assert.deepEqual(left, []);
    // Without it, the check above only passes when the kernel is quick.
    assert.ok(args.includes('--as-pid-1'));
  });

  for (const proc of ['fresh proc mount', 'denied proc mount']) {
    it(`gives each review setup private package-manager paths with ${proc}`, async () => {
      await using dir = await tempDirectory('vespiary-setup-');
      const cwd = join(dir.path, 'export');
      await mkdir(cwd);
      const bwrap =
        proc === 'denied proc mount'
          ? `#!/bin/sh
case "$*" in
  *"--proc /proc"*) echo "Can't mount proc on /proc" >&2; exit 1 ;;
  *"--tmpfs /proc --remount-ro /proc"*) exit 0 ;;
  *) exit 2 ;;
esac
`
          : '#!/bin/sh\nexit 0\n';
      await writeFile(join(dir.path, 'bwrap'), bwrap, {
        mode: 0o700,
      });
      const shared = {
        XDG_CONFIG_HOME: join(dir.path, 'shared-config'),
        XDG_DATA_HOME: join(dir.path, 'shared-data'),
        XDG_CACHE_HOME: join(dir.path, 'shared-cache'),
        XDG_STATE_HOME: join(dir.path, 'shared-state'),
        XDG_RUNTIME_DIR: join(dir.path, 'shared-runtime'),
      };
      const run = /** @type {WrapperRun} */ (
        /** @type {unknown} */ ({
          files: { scratch: dir.path },
          hidden: [],
          env: { ...shared, PATH: dir.path },
          spec: { cwd, review: {} },
        })
      );
      const setup = {
        command: 'pnpm install --frozen-lockfile',
        reviewInstall: false,
        env: ['PATH', ...Object.keys(shared)],
        timeoutMs: 10_000,
      };
      const first = await setupInvocation(run, setup);
      const second = await setupInvocation(run, setup);
      assert.notEqual(first.env.HOME, second.env.HOME);
      for (const { args, env } of [first, second]) {
        assert.ok(args.includes('--as-pid-1'));
        assert.ok(args.includes('--unshare-pid'));
        assert.equal(args.includes('--proc'), proc === 'fresh proc mount');
        assert.equal(
          args.includes('--remount-ro'),
          proc === 'denied proc mount'
        );
        const { HOME: home } = env;
        assert.equal(env.XDG_CONFIG_HOME, join(home, '.config'));
        assert.equal(env.XDG_DATA_HOME, join(home, '.local', 'share'));
        assert.equal(env.XDG_CACHE_HOME, join(home, '.cache'));
        assert.equal(env.XDG_STATE_HOME, join(home, '.local', 'state'));
        assert.equal(env.XDG_RUNTIME_DIR, join(home, 'run'));
        const runtime = await fileStat(env.XDG_RUNTIME_DIR);
        assert.ok(runtime.isDirectory());
        if (process.platform !== 'win32') {
          assert.equal(runtime.mode & 0o777, 0o700);
        }
        assert.equal(env.npm_config_store_dir, join(home, '.pnpm-store'));
        assert.equal(env.pnpm_config_store_dir, env.npm_config_store_dir);
        assert.deepEqual(
          args.flatMap((arg, index) =>
            arg === '--bind' ? [args[index + 2]] : []
          ),
          [cwd, home, '/dev/vsp']
        );
        assert.deepEqual(args.slice(-3), ['/bin/sh', '-c', setup.command]);
      }
      for (const [name, path] of Object.entries(shared)) {
        assert.equal(run.env[name], path);
      }
    });
  }

  it('leaves a command alone when no sandbox is wanted', async () => {
    const invocation = { command: 'codex', args: ['exec'] };
    const boxed = await sandboxedCommand([], invocation, process.env, {
      enabled: false,
    });
    assert.deepEqual(boxed, invocation);
  });
});
