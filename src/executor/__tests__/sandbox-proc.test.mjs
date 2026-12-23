import assert from 'node:assert/strict';
import { mkdir, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { pathExists } from '#core/fs.mjs';
import { commandFailure, runCommand } from '#core/process.mjs';
import { tempDirectory } from '#test/temp.mjs';

import {
  detectProcMode,
  restrictWrites,
  sandboxedCommand,
} from '../sandbox-probe.mjs';
import { setupInvocation } from '../setup-invocation.mjs';

/** @import { WrapperRun } from '../types.d.ts' */

describe('the sandbox /proc modes', () => {
  it('mounts a fresh /proc in a new PID namespace by default', () => {
    const args = restrictWrites(['/w'], ['true'], 'mount');
    assert.ok(args.includes('--unshare-pid'));
    assert.deepEqual(
      args.slice(args.indexOf('--proc'), args.indexOf('--proc') + 2),
      ['--proc', '/proc']
    );
  });

  it('keeps the PID namespace private where only the read-only /proc of the host can be had', () => {
    const args = restrictWrites(['/w'], ['true'], 'shared');
    assert.ok(args.includes('--unshare-pid'));
    assert.equal(args.includes('--proc'), false);
    const at = args.indexOf('--ro-bind', args.indexOf('/dev'));
    assert.deepEqual(args.slice(at, at + 3), ['--ro-bind', '/proc', '/proc']);
    assert.deepEqual(
      args.slice(args.indexOf('--bind'), args.indexOf('--bind') + 3),
      ['--bind', '/w', '/w']
    );
    assert.deepEqual(args.slice(-1), ['true']);
  });

  for (const mode of /** @type {const} */ (['mount', 'shared'])) {
    it(`reaches no process outside, and ends all of its own (${mode})`, async t => {
      const works = await runCommand(
        'bwrap',
        restrictWrites([], ['true'], mode)
      );
      if (works.code !== 0) {
        t.skip(`bubblewrap cannot do this here: ${commandFailure(works)}`);
        return;
      }
      await using dir = await tempDirectory('vespiary-pids-');
      const { pid } = process;
      const script = `kill -0 ${pid} 2>/dev/null && echo reached
(sleep 0.5; echo late > ${dir.path}/late) &
test -n "$(readlink /proc/self)" && echo ok
read -r _ _ _ _ group _ < /proc/self/stat; echo "$group"`;
      const { command, args } = {
        command: 'bwrap',
        args: restrictWrites([dir.path], ['sh', '-c', script], mode),
      };
      const result = await runCommand(command, args);
      const [said, group] = result.stdout.trim().split('\n');
      assert.equal(said, 'ok', result.stderr);
      // 0 stands for a process group outside. A signal to it would leave.
      const stat = await readFile('/proc/self/stat', 'utf8');
      assert.ok(!['0', stat.split(' ')[4]].includes(group), group);
      await delay(1000);
      const late = await pathExists(join(dir.path, 'late'));
      assert.equal(late, false);
    });
  }

  it("ends all of a review's setup before it reports its end", async t => {
    const mode = await detectProcMode(process.env);
    const works = await runCommand('bwrap', restrictWrites([], ['true'], mode));
    if (works.code !== 0) {
      t.skip(`bubblewrap cannot do this here: ${commandFailure(works)}`);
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

  it('leaves a command alone when no sandbox is wanted', async () => {
    const invocation = { command: 'codex', args: ['exec'] };
    const boxed = await sandboxedCommand([], invocation, process.env, {
      enabled: false,
    });
    assert.deepEqual(boxed, invocation);
  });
});
