import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { it } from 'node:test';

// Feed the real reporter from a single process so the timeout reaps the
// entire fixture, including on platforms without process groups.
const runner = `
  import report from '${import.meta.resolve('../gate-node.mjs')}';
  import { writeFileSync } from 'node:fs';
  import { resolve } from 'node:path';
  async function* events() {
    for (const name of ['slow.mjs', 'done.mjs', 'queued.mjs']) {
      const data = { nesting: 0, name, file: resolve(name) };
      yield { type: 'test:enqueue', data };
      if (name !== 'queued.mjs') yield { type: 'test:dequeue', data };
      if (name === 'done.mjs') yield { type: 'test:complete', data };
    }
    if (process.env.HANG) setInterval(() => {}, 1000);
    yield { type: 'test:fail', data: { name: 'broken', file: resolve('done.mjs'),
      details: { error: { failureType: 'testCodeFailure' } } } };
    yield { type: 'test:summary', data: { counts: { tests: 1, cancelled: 0 } } };
  }
  for await (const result of report(events())) {
    writeFileSync(process.env.VESPIARY_GATE_REPORT, result);
    process.exitCode = 1;
  }
`;

/**
 * Shorten the real spawn timeout without exposing a gate option.
 * @param {boolean} hang - Keep the fixture alive
 * @param {string[]} args - Output options
 * @returns {string}
 */
function gate(hang, ...args) {
  const preload = `
    import child from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    const spawn = child.spawnSync;
    child.spawnSync = (bin, args, options) =>
      spawn(bin, ['--input-type=module', '-e', ${JSON.stringify(runner)}],
        { ...options, timeout: 1000 });
    syncBuiltinESMExports();
  `;
  const result = spawnSync(
    process.execPath,
    [
      '--import',
      `data:text/javascript,${encodeURIComponent(preload)}`,
      'scripts/gate.mjs',
      '--only=test',
      ...args,
    ],
    {
      env: { ...process.env, HANG: hang ? '1' : '' },
      timeout: 15000,
      encoding: 'utf8',
    }
  );
  assert.equal(result.status, 1, result.stderr);
  return result.stdout;
}

it('names the timed-out step and only unfinished files in both formats', () => {
  const output = gate(true);
  assert.match(output, /test timed out and was stopped after 90 minutes/);
  assert.match(output, /running: slow.mjs/);
  assert.match(output, /queued: queued.mjs/);
  assert.doesNotMatch(output, /done.mjs/);
  const {
    ok,
    results: [result],
  } = JSON.parse(gate(true, '--json'));
  assert.equal(ok, false);
  assert.equal(result.step, 'test');
  assert.equal(result.status, 'failed');
  assert.equal(result.timedOut, true);
  assert.match(result.message, /stopped after 90 minutes/);
  assert.deepEqual(result.unfinished, {
    running: ['slow.mjs'],
    queued: ['queued.mjs'],
  });
});

it('does not label an ordinary failure as a timeout', () => {
  assert.equal(gate(false).trim(), 'test  failed\n  FAIL done.mjs > broken');
  const [result] = JSON.parse(gate(false, '--json')).results;
  assert.equal(result.status, 'failed');
  assert.equal(result.timedOut, undefined);
});
