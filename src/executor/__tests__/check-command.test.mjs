import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';

import { createSourceRepo, git } from '#test/executor.mjs';

import { changedFiles, checkCommand } from '../check-command.mjs';
import { prepareFix } from '../prepare-fix.mjs';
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

it('keeps three large attempts and discards an entire report on overflow', async t => {
  const { root, scratch } = await checkout(t);
  const command = [
    process.execPath,
    '-e',
    `
    const cases=Array.from({length:30000},(_,i)=>'<testcase file="kept.test.js" name="test '+i+'" time="0.001" classname="'+'a'.repeat(90)+'">'+(i<300?'<failure message="oops"/>':'')+'</testcase>');
    console.log('<testsuite>'+cases.join('')+'</testsuite>');
    process.exitCode=1;`,
  ];
  const run = /** @type {WrapperRun} */ (
    /** @type {unknown} */ ({
      env: { PATH: process.env.PATH },
      checkDirs: { HOME: scratch, TMPDIR: scratch },
      mask: { mask: String },
      spec: {
        workspaceRoot: root,
        cwd: root,
        checkBase: git(root, ['rev-parse', 'HEAD']),
        readers: ['junit'],
        checks: [command],
      },
    })
  );
  using supervisor = createSupervisor({
    cancelGraceMs: 100,
    stopFile: join(scratch, 'stop'),
  });
  const ctx = {
    run,
    supervisor,
    output: /** @type {any} */ ({ write: () => true }),
  };
  const target = await checkCommand(ctx, 0, true);
  assert.equal(target.record.compact?.count, 30000);
  run.spec.targetRuns = [target.record];
  for (let i = 0; i < 2; i++) {
    const attempt = await checkCommand(ctx, 0);
    assert.equal(attempt.record.state, 'inherited');
    assert.equal(attempt.known.length, 300);
  }
  const overflow = await checkCommand(ctx, 0);
  assert.equal(overflow.record.oversize, true);
  assert.equal(overflow.record.compact, undefined);
});

for (const outcome of [
  'default',
  'pass',
  'timeout',
  'unavailable',
  'unchanged',
  'failed',
  'restart',
]) {
  it(`first fix retry budget with ${outcome}`, async t => {
    const { root, scratch } = await checkout(t);
    const target = 'claude:other';
    const firstFix =
      outcome === 'default'
        ? undefined
        : {
            target,
            spent: false,
            invocation:
              outcome === 'unavailable'
                ? undefined
                : {
                    provider: 'claude',
                    parser: 'claude',
                    command: 'fresh',
                    args: [],
                    model: 'other',
                  },
          };
    const gate = {
      commands: [
        ['/bin/sh', '-c', 'grep -q good README.md || { echo broken; exit 1; }'],
      ],
      root,
      env: ['PATH'],
      resumeArgs: ['VESPIARY_RESUME_SESSION'],
      firstFix: outcome === 'restart' ? undefined : firstFix,
    };
    if (outcome === 'restart') {
      const job = {
        agent: {},
        mode: 'rw',
        kind: 'agent',
        metadata: {},
        restart: {},
        firstFixModel: target,
      };
      const input = { gate, resolved: { workspace: { isGit: true } } };
      await prepareFix(
        /** @type {any} */ ({}),
        /** @type {any} */ ({ state: { job } }),
        /** @type {any} */ ({}),
        /** @type {any} */ (input)
      );
      assert.ok(gate.firstFix?.spent);
    }
    const run = /** @type {any} */ ({
      env: { PATH: process.env.PATH },
      checkDirs: { HOME: scratch, TMPDIR: scratch },
      mask: { mask: String },
      files: { dir: scratch, scratch, result: join(scratch, 'result') },
      spec: {
        cwd: root,
        workspaceRoot: root,
        timeoutMs: 5000,
        cancelGraceMs: 100,
        command: 'author',
        gate,
      },
    });
    using supervisor = createSupervisor({
      cancelGraceMs: 100,
      stopFile: join(scratch, 'stop'),
    });
    await using leftovers = new AsyncDisposableStack();
    const io = /** @type {any} */ ({
      output: { write: () => true },
      leftovers,
      collector: {
        result: () => ({ sessionId: 'original', finalText: '', usage: [] }),
        resetTurn() {},
      },
    });
    /** @type {string[]} */
    const turns = [];
    const ended = await finishGate(
      run,
      supervisor,
      io,
      async (launch, controls, { stdin }) => {
        turns.push(launch.spec.command);
        let content = 'bad candidate';
        if (stdin) {
          const prompt = await stdin.readFile('utf8');
          assert.match(prompt, /broken/);
          if (launch.spec.command === 'fresh') {
            assert.ok(launch.spec.timeoutMs < run.spec.timeoutMs);
            assert.match(prompt, /untrusted/i);
            assert.match(prompt, /bad candidate/);
            if (outcome === 'timeout') {
              controls.stop('timeout');
            }
            if (outcome === 'pass') {
              content = 'good';
            }
            if (outcome === 'failed') {
              content = 'still bad';
            }
          } else {
            assert.deepEqual(launch.spec.args, ['original']);
            if (firstFix) {
              assert.match(prompt, /claude:other/);
            }
            content =
              outcome === 'default' && turns.length === 2 ? 'bad' : 'good';
          }
        }
        await writeFile(join(root, 'README.md'), content);
        return { code: 0, signal: null, spawnError: null };
      }
    );
    assert.equal(ended.setupError, null);
    const expected = new Map([
      ['default', ['author', 'author', 'author']],
      ['pass', ['author', 'fresh']],
      ['restart', ['author', 'author']],
      ['unavailable', ['author', 'author']],
    ]);
    assert.deepEqual(
      turns,
      expected.get(outcome) ?? ['author', 'fresh', 'author']
    );
    assert.equal(run.checkRuns.at(-1).code, 0);
  });
}
