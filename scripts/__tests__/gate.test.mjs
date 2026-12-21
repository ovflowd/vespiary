import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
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

import { exceptions, select, verdict } from '../gate.mjs';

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
  assert.equal(verdict('test:upgrade', 1, data, known), 'failed');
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
          'test:upgrade': 'node probe.mjs test',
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
            '--only=test,test:storybook,test:upgrade',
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
