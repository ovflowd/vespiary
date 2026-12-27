import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';

import { createSourceRepo, git } from '#test/executor.mjs';

import { changedFiles } from '../check-command.mjs';
import { finishGate } from '../run-gate.mjs';
import { createSupervisor } from '../supervisor.mjs';

/** @import { TestContext } from 'node:test' */
/** @import { AgentIo, WrapperRun } from '../types.d.ts' */

/** @param {TestContext} t - Test
 * @returns {Promise<{root:string,scratch:string}>} A checkout and a folder
 * beside it */
async function checkout(t) {
  const root = await createSourceRepo();
  const scratch = await mkdtemp(join(tmpdir(), 'vsp-check-'));
  t.after(async () => {
    await rm(scratch, { recursive: true, force: true });
    await rm(root, { recursive: true, force: true });
  });
  await writeFile(join(root, '.gitignore'), 'dist/\n');
  await writeFile(join(root, 'kept.test.js'), 'kept');
  git(root, ['add', '.']);
  git(root, ['commit', '-qm', 'tests']);
  return { root, scratch };
}

it('counts a test file the base does not have as changed', async t => {
  const { root, scratch } = await checkout(t);
  const run = /** @type {WrapperRun} */ (
    /** @type {unknown} */ ({
      env: { PATH: process.env.PATH },
      checkDirs: { HOME: scratch },
      spec: {
        workspaceRoot: root,
        cwd: root,
        checkBase: git(root, ['rev-parse', 'HEAD']),
        checksEnv: ['PATH'],
      },
    })
  );
  using supervisor = createSupervisor({
    cancelGraceMs: 100,
    stopFile: join(scratch, 'stop'),
  });
  // The query writes nothing to the job's log.
  const output = /** @type {any} */ ({});
  const changed = await changedFiles({ run, supervisor, output }, [
    'kept.test.js',
    'dist/built.test.js',
  ]);
  assert.deepEqual(changed, ['dist/built.test.js']);
});

it('runs the agent although the target hangs', async t => {
  const { root, scratch } = await checkout(t);
  const fixed = join(scratch, 'fixed');
  const command = [
    process.execPath,
    '-e',
    `if (require('node:fs').existsSync(${JSON.stringify(fixed)})) console.log('<testsuite><testcase file="a" name="one"/></testsuite>'); else setInterval(() => {}, 1000)`,
  ];
  const run = /** @type {WrapperRun} */ (
    /** @type {unknown} */ ({
      env: { PATH: process.env.PATH },
      checkDirs: { HOME: scratch, TMPDIR: scratch },
      mask: { mask: String },
      files: { dir: scratch, scratch },
      spec: {
        workspaceRoot: root,
        cwd: root,
        checkBase: git(root, ['rev-parse', 'HEAD']),
        readers: ['junit'],
        timeoutMs: 2000,
        cancelGraceMs: 100,
        gate: { commands: [command], root, env: ['PATH'], resumeArgs: [] },
      },
    })
  );
  using supervisor = createSupervisor({
    cancelGraceMs: 100,
    stopFile: join(scratch, 'stop'),
  });
  const io = /** @type {AgentIo} */ (
    /** @type {unknown} */ ({
      output: { write: () => true },
      collector: { result: () => ({ isError: false, finalText: '' }) },
    })
  );
  const { exit, setupError } = await finishGate(
    run,
    supervisor,
    io,
    async () => {
      await writeFile(fixed, 'yes');
      return { code: 0, signal: null, spawnError: null };
    }
  );
  assert.equal(setupError, null);
  assert.equal(exit.code, 0);
  assert.equal(run.checkRuns?.[0].reason, 'timeout');
});
