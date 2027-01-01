import assert from 'node:assert/strict';
import {
  lstat,
  mkdir,
  mkdtempDisposable,
  readFile,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { it } from 'node:test';

import { KeyMask } from '#core/key-mask.mjs';
import { checkFolders } from '#executor/check-environment.mjs';
import { gateSpec } from '#executor/completion-gate.mjs';
import { runChecks } from '#executor/run-checks.mjs';
import { finishGate } from '#executor/run-gate.mjs';
import { setupInvocation } from '#executor/setup-invocation.mjs';
import { createSupervisor } from '#executor/supervisor.mjs';
import { environmentKeys } from '#providers/job-keys.mjs';

/** @import { AgentIo, WrapperRun } from '#executor/types.d.ts' */

const probe = `
const {writeFileSync,readFileSync} = require('node:fs')
const env = process.env
writeFileSync('observed', JSON.stringify({
  env, mask: process.umask(),
  tool: readFileSync(env.HOME + '/tool','utf8'),
  cached: readFileSync(env.XDG_CACHE_HOME + '/cached','utf8')
}))
`;

for (const layout of ['/home/vespiary', '/var/lib/vespiary']) {
  for (const stage of ['completion', 'merge']) {
    it(`keeps ${stage} checks independent of ${layout}`, async () => {
      await using work = await mkdtempDisposable(join(tmpdir(), 'work-'));
      const cwd = work.path;
      const scratch = join(cwd, layout, 'jobs/job/scratch');
      const cache = join(cwd, layout, '.cache');
      await mkdir(scratch, { recursive: true, mode: 0o700 });
      await mkdir(cache, { mode: 0o700 });
      await writeFile(join(cache, 'cached'), 'warm\n');
      const env = {
        PATH: process.env.PATH ?? '',
        HOME: scratch,
        TMPDIR: scratch,
        XDG_CACHE_HOME: cache,
        XDG_DATA_HOME: join(scratch, '.local/share'),
        XDG_STATE_HOME: join(scratch, '.local/state'),
        XDG_RUNTIME_DIR: '/run/user/123',
        VESPIARY_TOKEN: 'private',
        GIT_CONFIG_GLOBAL: join(layout, '.gitconfig'),
        GIT_NO_REPLACE_OBJECTS: '',
        GIT_GRAFT_FILE: join(layout, 'grafts'),
      };
      const checks = [[process.execPath, '-e', probe]];
      const gate = gateSpec(checks, [], env, cwd);
      const spec = {
        cwd,
        workspaceRoot: cwd,
        timeoutMs: 10000,
        ...(stage === 'completion'
          ? { gate }
          : { checks, checksEnv: gate.env }),
      };
      const run = /** @type {WrapperRun} */ (
        /** @type {unknown} */ ({
          env,
          mask: new KeyMask(environmentKeys(env)),
          spec,
          files: { dir: dirname(scratch), scratch },
        })
      );
      const io = /** @type {AgentIo} */ (
        /** @type {unknown} */ ({
          output: { write() {} },
          collector: { result: () => ({ isError: false }) },
        })
      );
      let tree;
      {
        await using stack = new AsyncDisposableStack();
        run.checkDirs = await checkFolders(cwd, stack);
        tree = dirname(run.checkDirs.HOME);
        using supervisor = createSupervisor({
          stopFile: join(cwd, 'stop'),
          cancelGraceMs: 100,
        });
        const setup = await setupInvocation(run, {
          command:
            'echo tool > "$HOME/tool" && echo cache >> "$XDG_CACHE_HOME/cached"',
          env: gate.env,
          timeoutMs: 10000,
        });
        const installed = await supervisor.run(setup.command, setup.args, {
          cwd,
          env: setup.env,
          stdio: ['ignore', 'ignore', 'ignore'],
        });
        assert.equal(installed.code, 0);
        assert.equal(setup.env.HOME, env.HOME);
        assert.equal(setup.env.XDG_CACHE_HOME, cache);
        assert.equal(setup.env.TMPDIR, run.checkDirs.TMPDIR);
        const tool = await readFile(join(env.HOME, 'tool'), 'utf8');
        assert.equal(tool, 'tool\n');
        if (stage === 'completion') {
          const result = await finishGate(run, supervisor, io, async () => ({
            code: 0,
            signal: null,
            spawnError: null,
          }));
          assert.equal(result.setupError, null);
        } else {
          await runChecks(run, supervisor, io);
        }
        const data = await readFile(join(cwd, 'observed'), 'utf8');
        const seen = JSON.parse(data);
        assert.equal(seen.tool, 'tool\n');
        assert.equal(seen.cached, 'warm\ncache\n');
        assert.equal(seen.env.HOME, scratch);
        assert.equal(seen.env.XDG_CACHE_HOME, cache);
        assert.equal(seen.env.XDG_DATA_HOME, env.XDG_DATA_HOME);
        assert.equal(seen.env.XDG_STATE_HOME, env.XDG_STATE_HOME);
        assert.equal(seen.mask, 0o077);
        assert.equal(seen.env.VESPIARY_TOKEN, undefined);
        assert.equal(seen.env.PATH, env.PATH);
        assert.equal(
          seen.env.GIT_CONFIG_GLOBAL,
          join(run.checkDirs.HOME, '.gitconfig')
        );
        assert.equal(seen.env.GIT_NO_REPLACE_OBJECTS, '1');
        assert.equal(seen.env.GIT_GRAFT_FILE, '/dev/null/none');
        assert.equal(seen.env.GIT_CONFIG_NOSYSTEM, '1');
        assert.equal(seen.env.GIT_ATTR_NOSYSTEM, '1');
        assert.equal(seen.env.GIT_CONFIG_VALUE_1, cwd);
        assert.equal(seen.env.GIT_CONFIG_VALUE_2, '/dev/null');
        for (const [index, key, value] of [
          [4, 'core.commitGraph', 'false'],
          [5, 'core.multiPackIndex', 'false'],
          [6, 'core.excludesFile', '/dev/null'],
          [7, 'core.attributesFile', '/dev/null'],
        ]) {
          assert.equal(seen.env[`GIT_CONFIG_KEY_${index}`], key);
          assert.equal(seen.env[`GIT_CONFIG_VALUE_${index}`], value);
        }
        assert.equal(env.HOME, scratch);
        assert.notEqual(seen.env.HOME, seen.env.TMPDIR);
        for (const [key, dir] of Object.entries(run.checkDirs)) {
          if (key !== 'HOME') {
            assert.equal(seen.env[key], dir);
          }
          assert.equal(dirname(dir), tree);
          const info = await lstat(dir);
          assert.equal(info.uid, process.getuid?.());
          assert.equal(info.mode & 0o777, 0o700);
        }
      }
      const cached = await readFile(join(cache, 'cached'), 'utf8');
      const installedTool = await readFile(join(scratch, 'tool'), 'utf8');
      assert.equal(cached, 'warm\ncache\n');
      assert.equal(installedTool, 'tool\n');
      await assert.rejects(lstat(tree), { code: 'ENOENT' });
    });
  }
}
