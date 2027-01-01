import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  mkdir,
  mkdtempDisposable,
  readdir,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';

import { exceptions, select, verdict, withLeftOut } from '../gate.mjs';

it('selects gate scripts without allowing empty or unknown runs', () => {
  const selected = select([
    '--only=test:storybook,lint,test',
    '--skip-storybook',
    '--json',
    '--changed',
  ]);
  assert.deepEqual(selected.chosen, ['lint', 'test']);
  assert.ok(selected.json && selected.changed);
  assert.throws(() => select(['--only=typo']));
  assert.throws(() => select(['--only=test:storybook', '--skip-storybook']));
});

it('limits exceptions to exact failures in a completed run', () => {
  const entry = {
    step: 'test',
    id: 'file > case',
    reason: 'Tracked',
    date: '2026-12-20',
  };
  const known = exceptions.parse([entry]);
  assert.throws(() => exceptions.parse([{ ...entry, reason: '' }]));
  assert.throws(() => exceptions.parse([{ ...entry, date: undefined }]));
  const data = {
    failures: [entry.id],
    skipped: [],
    complete: true,
    blocked: false,
  };
  assert.equal(verdict('test', 1, data, known), 'known-failure');
  assert.equal(verdict('test:storybook', 1, data, known), 'failed');
  for (const change of [
    { failures: [] },
    { failures: [entry.id, 'new'] },
    { blocked: true },
    { complete: false },
  ]) {
    assert.equal(verdict('test', 1, { ...data, ...change }, known), 'failed');
  }
  assert.equal(
    verdict(
      'test',
      0,
      {
        ...data,
        failures: [],
        skipped: [{ id: 'one', reason: 'no namespace' }],
      },
      known
    ),
    'skipped-with-reason'
  );
});

it(
  'keeps gate sockets inside long private scratch paths',
  { skip: process.platform !== 'linux' },
  async () => {
    await using dir = await mkdtempDisposable(join(tmpdir(), 'gate-test-'));
    await mkdir(join(dir.path, 'test'));
    await writeFile(join(dir.path, 'test/known-failures.json'), '[]');
    await writeFile(
      join(dir.path, 'package.json'),
      JSON.stringify({
        scripts: {
          test: 'node probe.mjs test',
          'test:storybook': 'node probe.mjs story',
        },
      })
    );
    await writeFile(
      join(dir.path, 'probe.mjs'),
      `
    import assert from 'node:assert/strict';
    import { realpathSync, writeFileSync } from 'node:fs';
    import { socketPath } from '${import.meta.resolve('#test/socket.mjs')}';
    import { createServer } from 'node:net';
    import { tmpdir } from 'node:os';
    import { dirname, join } from 'node:path';
    assert.equal(dirname(realpathSync(tmpdir())), realpathSync(process.env.PARENT));
    const server = createServer();
    const node = process.argv[2] === 'test';
    if (node) assert.equal(tmpdir(), realpathSync(tmpdir()));
    const path = node ? socketPath : join;
    server.listen(path(tmpdir(), 'x'.repeat(64)), () => server.close(() => {
      writeFileSync(process.env.VESPIARY_GATE_REPORT, JSON.stringify({
        failures: [], skipped: [], blocked: false, complete: true,
      }));
    }));
  `
    );
    for (const name of ['job', 'x'.repeat(120)]) {
      const parent = join(dir.path, name);
      await mkdir(parent);
      const link = join(dir.path, `${name}-link`);
      await symlink(parent, link);
      for (const temporary of [parent, link]) {
        execFileSync(
          process.execPath,
          [
            join(import.meta.dirname, '../gate.mjs'),
            '--only=test,test:storybook',
          ],
          {
            cwd: dir.path,
            env: { ...process.env, TMPDIR: temporary, PARENT: parent },
            stdio: 'pipe',
          }
        );
        const remaining = await readdir(parent);
        assert.deepEqual(remaining, []);
      }
    }
  }
);

it('keeps its reporters out of the test runs that a test starts', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'gate-test-'));
  await mkdir(join(dir.path, 'test'));
  await mkdir(join(dir.path, 'nested'));
  await writeFile(join(dir.path, 'test/known-failures.json'), '[]');
  await writeFile(
    join(dir.path, 'package.json'),
    JSON.stringify({ scripts: { test: 'node --test outer.test.mjs' } })
  );
  await writeFile(
    join(dir.path, 'nested/inner.test.mjs'),
    `
    import { it } from 'node:test';
    it('fails', () => { throw new Error('broken'); });
  `
  );
  await writeFile(
    join(dir.path, 'outer.test.mjs'),
    `
    import assert from 'node:assert/strict';
    import { spawnSync } from 'node:child_process';
    import { it } from 'node:test';
    it('starts a run of its own', () => {
      const { NODE_TEST_CONTEXT: _, ...env } = process.env;
      const { status, stderr } = spawnSync(
        process.execPath,
        ['--test', 'inner.test.mjs'],
        { cwd: 'nested', env, encoding: 'utf8' }
      );
      assert.equal(status, 1, stderr);
    });
  `
  );
  const { NODE_TEST_CONTEXT: _, ...env } = process.env;
  const { status, stdout, stderr } = spawnSync(
    process.execPath,
    [join(import.meta.dirname, '../gate.mjs'), '--only=test', '--json'],
    { cwd: dir.path, env, encoding: 'utf8', timeout: 60_000 }
  );
  assert.equal(status, 0, stderr);
  assert.deepEqual(JSON.parse(stdout).results, [
    { step: 'test', status: 'passed', failures: [], skipped: [] },
  ]);
});

/**
 * Runs a script as if one module had changed, without running its tests.
 * @param {string[]} args - Script and options
 * @param {NodeJS.ProcessEnv} [env] - Further variables
 * @param {string} [path] - The changed file
 * @returns {{stdout: string, ran: string[]}} Output, and the test files that
 * the script wanted to run
 */
function pretend(args, env, path = 'src/services/queue/enqueue.mjs') {
  const preload = `
    import child from 'node:child_process';
    import { writeFileSync } from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    child.execFileSync = (bin, [name]) =>
      name === 'diff' ? '${path}\\0' : '';
    child.spawnSync = (bin, args, { env }) => {
      process.stderr.write(JSON.stringify(args) + '\\n');
      if (env) writeFileSync(env.VESPIARY_GATE_REPORT, JSON.stringify({
        failures: [], skipped: [], blocked: false, complete: true,
      }));
      return { status: 0, stdout: '', stderr: '' };
    };
    syncBuiltinESMExports();
  `;
  const { status, stdout, stderr } = spawnSync(
    process.execPath,
    [
      '--import',
      `data:text/javascript,${encodeURIComponent(preload)}`,
      ...args,
    ],
    {
      env: { ...process.env, VESPIARY_TEST_FULL: '', ...env },
      encoding: 'utf8',
      timeout: 60_000,
    }
  );
  assert.equal(status, 0, stderr);
  const line = stderr.split('\n').find(text => text.startsWith('['));
  /** @type {string[]} */
  const command = JSON.parse(line ?? '[]');
  return { stdout, ran: command.filter(arg => arg.endsWith('.test.mjs')) };
}

it('says what a quick run left out, and never calls it passed', () => {
  const gate = ['scripts/gate.mjs', '--only=test', '--json'];
  const usual = pretend([...gate, '--changed']);
  assert.deepEqual(JSON.parse(usual.stdout), {
    ok: true,
    results: [{ step: 'test', status: 'passed', failures: [], skipped: [] }],
  });

  const quick = pretend([...gate, '--quick']);
  const summary = JSON.parse(quick.stdout);
  const [{ status, skipped, leftOut }] = summary.results;
  assert.equal(summary.quick, true);
  assert.equal(status, 'skipped-with-reason');
  assert.ok(leftOut.length);
  assert.deepEqual([...quick.ran, ...leftOut].toSorted(), usual.ran.toSorted());
  const note = `--quick left out ${leftOut.length} slow test file(s), so this is not the full check. npm run gate -- --changed and GitHub run them.`;
  assert.deepEqual(skipped, [{ id: 'slow test files', reason: note }]);

  const text = pretend(['scripts/gate.mjs', '--only=test', '--quick']);
  assert.ok(text.stdout.includes(`SKIP slow test files (${note})`));
  // The script for the Node tests alone.
  const alone = pretend(['scripts/affected.mjs', 'test', '--quick']);
  assert.equal(alone.stdout, `${note}\n`);
  assert.deepEqual(alone.ran, quick.ran);
  const changed = pretend(['scripts/affected.mjs', 'test']);
  assert.equal(changed.stdout, '');
  assert.deepEqual(changed.ran, usual.ran);
});

it('runs the whole suite for a quick run too when asked to', () => {
  const { stdout, ran } = pretend(
    ['scripts/gate.mjs', '--only=test', '--quick', '--json'],
    { VESPIARY_TEST_FULL: '1' }
  );
  const { results } = JSON.parse(stdout);
  assert.deepEqual(ran, []);
  assert.equal(results[0].status, 'passed');
  assert.equal(results[0].leftOut, undefined);
});

it('keeps a failure of a quick run a failure', () => {
  const failed = { status: 'failed', skipped: [] };
  assert.equal(withLeftOut(failed, ['slow.test.mjs']).status, 'failed');
  assert.equal(withLeftOut(failed, []), failed);
});

it('says that a quick run checked a shared change, and of what kind', () => {
  const options = ['scripts/gate.mjs', '--only=test', '--quick', '--json'];
  for (const [path, last] of [
    ['bin/vespiary.mjs', 'only the nearest slow ones.'],
    ['package.json', 'so it can still break them.'],
  ]) {
    const { stdout, ran } = pretend(options, {}, path);
    const [{ status, skipped, leftOut, shared }] = JSON.parse(stdout).results;
    assert.equal(status, 'skipped-with-reason');
    assert.deepEqual(shared, [path]);
    assert.ok(ran.length && leftOut.length);
    const [{ reason }] = skipped;
    assert.ok(reason.startsWith(`--quick left out ${leftOut.length} slow`));
    assert.ok(reason.includes(`Any test can depend on ${path}: every fast`));
    assert.ok(reason.endsWith(last), reason);
  }
});
