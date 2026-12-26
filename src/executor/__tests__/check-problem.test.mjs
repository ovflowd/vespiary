import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';

import { checkProblem } from '../check-problem.mjs';

const place = { cwd: '/', root: '/' };

/** @param {number|null} code - Exit code
 * @param {string} [errorCode] - Why it did not start
 * @returns {{ code: number | null; signal: null; spawnError: string | null; }}
 */
const exit = (code, errorCode) => ({
  code,
  signal: null,
  spawnError: errorCode ? `spawn make ${errorCode}` : null,
});

it('names the command that every shell reports as missing', async () => {
  for (const output of [
    'sh: 1: oxfmt: not found\n',
    'npm error code 127\nsh: line 1: oxfmt: command not found\nnpm error path /work\n',
    "env: 'oxfmt': No such file or directory\n",
    '/usr/bin/env: ‘oxfmt’: No such file or directory\n',
    'eslint: not found\nsh: oxfmt: not found\n',
  ]) {
    const problem = await checkProblem(
      ['npm', 'run', 'format:check'],
      exit(127),
      ['', output],
      place
    );
    assert.equal(
      problem,
      'oxfmt is not installed in the check job. Add an install step before it',
      output
    );
  }
});

it('tells missing files, modes and commands apart from failures', async () => {
  for (const [command, end, output, expected] of /** @type {const} */ ([
    ['oxfmt', exit(null, 'ENOENT'), '', /^oxfmt is not installed/],
    [
      'scripts/a.sh',
      exit(null, 'ENOENT'),
      '',
      /^scripts\/a\.sh does not exist/,
    ],
    ['scripts/a.sh', exit(null, 'EACCES'), '', /^scripts\/a\.sh is not exec/],
    [
      'make',
      exit(126),
      'sh: 1: ./a.sh: Permission denied',
      /^\.\/a\.sh is not/,
    ],
    ['make', exit(127), '', /^make is not installed/],
    [
      'make',
      exit(127),
      'sh: 1: ./a.sh: Permission denied',
      /^\.\/a\.sh is not executable/,
    ],
    ['make', exit(0), 'sh: 1: oxfmt: not found', undefined],
    ['make', exit(null), '', undefined],
  ])) {
    const problem = await checkProblem([command], end, ['', output], place);
    if (expected) {
      assert.match(String(problem), expected);
    } else {
      assert.equal(problem, undefined);
    }
  }
});

it('tells packages nobody installed from a broken import', async t => {
  const root = await mkdtemp(join(tmpdir(), 'vsp-check-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cwd = join(root, 'web');
  await mkdir(cwd);
  const check = ['npm', 'test'];
  const output =
    "Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'zod' imported from /a";
  const problem = await checkProblem(check, exit(1), ['', output], {
    cwd,
    root,
  });
  assert.equal(
    problem,
    'The packages of the project are not installed in the check job. Add an install step before npm test'
  );
  const file = "Error: Cannot find module './gone.mjs'";
  const broken = await checkProblem(check, exit(1), ['', file], { cwd, root });
  assert.equal(broken, undefined);
  await mkdir(join(root, 'node_modules'));
  const failed = await checkProblem(check, exit(1), ['', output], {
    cwd,
    root,
  });
  assert.equal(failed, undefined);
});

it('finds a missing command although the runner has an exit code of its own', async () => {
  const make = 'make: *** [Makefile:2: lint] Error 127';
  const missing = /^oxfmt is not installed/;
  for (const [out, error, expected] of /** @type {const} */ ([
    ['', `make: oxfmt: No such file or directory\n${make}`, missing],
    [
      '',
      `/bin/sh: line 1: oxfmt: command not found\nmake[1]: *** [Makefile:2: lint] Error 127\nmake: *** [Makefile:6: all] Error 2\n`,
      missing,
    ],
    ['', `make: ./a.sh: Permission denied\n${make}`, /^\.\/a\.sh is not exec/],
    ['', make, /^A command of make lint could not start/],
    // node --run
    ['> x', '/bin/sh: line 1: oxfmt: command not found\n', missing],
    ['', 'sh: 1: oxfmt: not found\n', missing],
    ['', 'env: ‘oxfmt’: No such file or directory\n', missing],
    // pnpm exec, pnpm --filter, Yarn
    [
      '\u001B[41m ERR_PNPM_RECURSIVE_EXEC_FIRST_FAIL \u001B[49m  Command "oxfmt" not found\n',
      '',
      missing,
    ],
    [
      '',
      'Error: ERR_PNPM_RECURSIVE_EXEC_FIRST_FAIL\n\n  × Command "oxfmt" not found\n\n',
      missing,
    ],
    [
      '',
      '/bin/sh: line 1: oxfmt: command not found\n[ELIFECYCLE] Command failed with exit code 127.\nError: ERR_PNPM_RECURSIVE_RUN_FIRST_FAIL\n\n  × "pnpm recursive run" failed in /work/a\n',
      missing,
    ],
    ['', 'error Command "oxfmt" not found.\ninfo Visit yarn', missing],
    // The command ran.
    ['', 'cat: gone: No such file or directory\n', undefined],
    ['', 'sh: 1: oxfmt: not found\n1 test failed\n', undefined],
    [`${make}\n${'ok\n'.repeat(10)}`, 'expected Error 127', undefined],
    ['', 'make: *** [Makefile:2: lint] Error 1\n', undefined],
  ])) {
    const problem = await checkProblem(
      ['make', 'lint'],
      exit(2),
      [out, error],
      place
    );
    assert.match(problem ?? 'none', expected ?? /^none$/, `${out}${error}`);
  }
});

it('looks for packages where the check needs them', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vsp-check-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = await realpath(dir);
  const web = join(root, 'web');
  await mkdir(join(web, 'node_modules'), { recursive: true });
  await writeFile(join(web, 'package.json'), '{}');
  const missing = "Cannot find module 'zod'";
  /**
   * @param {string} output - Diagnostics
   * @returns {Promise<string | undefined>}
   */
  const problem = output =>
    checkProblem(['npm', '--prefix', 'web', 'test'], exit(1), ['', output], {
      cwd: root,
      root,
    });
  for (const output of [
    `Error: ${missing}\nRequire stack:\n- ${web}/a.cjs`,
    `src/a.ts(1,1): error TS2307: ${missing} or its corresponding type declarations.`,
  ]) {
    const failed = await problem(output);
    assert.equal(failed, undefined, output);
  }
  const lost = await problem(
    `Error: ${missing}\nRequire stack:\n- ${root}/a.cjs`
  );
  assert.match(String(lost), /^The packages of the project are not installed/);
});
