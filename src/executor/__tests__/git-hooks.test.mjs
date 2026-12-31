import assert from 'node:assert/strict';
import { open, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { it, mock } from 'node:test';

import * as processTools from '#core/process.mjs';
import { tempDirectory } from '#test/temp.mjs';

/** @import { LaunchSpec, Supervisor } from '../types.d.ts' */

const probe = mock.fn(processTools.runCommand);
mock.module('#core/process.mjs', {
  namedExports: { ...processTools, runCommand: probe },
});
const { runGitHooks } = await import('../git-hooks.mjs');

for (const mode of ['mount', 'empty']) {
  for (const network of [false, true]) {
    it(`runs a blocking hook with its own proc layout (${mode}, network=${network})`, async () => {
      await using dir = await tempDirectory('pre-push-');
      const cwd = await realpath(dir.path);
      await using log = await open(join(cwd, 'log'), 'w');
      const mounted = ['--proc', '/proc'];
      const empty = ['--dir', '/proc'];
      /** @type {string[][]} */
      const attempted = [];
      probe.mock.mockImplementation(async (command, args) => {
        assert.equal(command, 'bwrap');
        assert.ok(args.includes('--unshare-all'));
        assert.ok(!args.includes('--symlink'));
        const end = args.indexOf('--');
        const layout = args.slice(0, end);
        attempted.push(layout);
        assert.equal(layout.includes('--share-net'), network);
        const bind = layout.indexOf('--bind');
        assert.deepEqual(layout.slice(bind, bind + 3), ['--bind', cwd, cwd]);
        assert.deepEqual(layout.slice(3, 7), [
          '--ro-bind',
          '/usr',
          '/usr',
          '--ro-bind-try',
        ]);
        assert.ok(!layout.includes('--remount-ro'));
        const proc = layout.slice(-2);
        assert.deepEqual(proc, attempted.length === 1 ? mounted : empty);
        const denied = mode === 'empty' && attempted.length === 1;
        return {
          code: denied ? 1 : 0,
          stderr: denied
            ? 'Cannot mount proc on /proc: Operation not permitted'
            : '',
          stdout: '',
        };
      });

      const spec = /** @type {LaunchSpec} */ ({
        cwd,
        shared: true,
        prePush: [
          {
            command: ['/bin/true'],
            cwd: '.',
            timeoutSeconds: 1,
            failure: 'block',
            network,
          },
        ],
      });
      /** @type {Supervisor['run']} */
      const runHook = async (command, args) => {
        assert.equal(command, '/usr/bin/bwrap');
        assert.deepEqual(args.slice(0, -4), attempted.at(-1));
        assert.deepEqual(args.slice(-4), ['--chdir', cwd, '--', '/bin/true']);
        return { code: 0, signal: null, spawnError: null };
      };
      const run = mock.fn(runHook);
      const supervisor = {
        run,
        kill() {},
        reason: /** @type {const} */ ('exit'),
      };
      const problem = await runGitHooks(spec, supervisor, log, {});
      assert.equal(problem, null);
      assert.equal(run.mock.callCount(), 1);
      assert.equal(attempted.length, mode === 'empty' ? 2 : 1);
    });
  }
}
