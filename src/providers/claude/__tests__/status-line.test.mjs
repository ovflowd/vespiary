import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { describe, it } from 'node:test';
import { promisify } from 'node:util';

import { hookEntry } from '#security/hook-entry.mjs';
import { mockHookHost } from '#test/hook-host.mjs';

import { createClaudeAdapter } from '../index.mjs';
import { readStatusLineWindows, runStatusLine } from '../status-line.mjs';

mockHookHost();

const NOW = Date.UTC(2026, 11, 17, 10, 0);

/**
 * Runs the status line on an input and returns what it printed.
 *
 * @param {string} input
 * @param {string} out
 * @returns {Promise<string>}
 */
const run = async (input, out) => {
  const stdout = new PassThrough();
  let printed = '';
  stdout.on('data', chunk => {
    printed += String(chunk);
  });
  const code = await runStatusLine({
    stdin: Readable.from([input]),
    stdout,
    out,
    now: NOW,
  });
  assert.equal(code, 0);

  return printed;
};

describe('claude status line', () => {
  it('saves the rate_limits it is given, prints them, and the adapter reads them back', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'vespiary-status-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const out = join(dir, 'status-line.json');
    const resets = Math.floor(NOW / 1000) + 600;
    const printed = await run(
      JSON.stringify({
        model: { id: 'x' },
        rate_limits: {
          five_hour: { used_percentage: 23.4, resets_at: resets },
          seven_day: { used_percentage: 41 },
        },
      }),
      out
    );
    assert.equal(printed, '5h 23% · week 41%\n');
    const info = await stat(out);
    assert.equal(info.mode & 0o777, 0o600);
    const windows = await readStatusLineWindows({
      VESPIARY_STATUS_LINE_FILE: out,
    });
    assert.deepEqual(windows, [
      {
        kind: 'session',
        usedPercent: 23.4,
        resetsAt: resets * 1000,
        windowMinutes: 300,
        observedAt: NOW,
      },
      {
        kind: 'weekly',
        usedPercent: 41,
        resetsAt: null,
        windowMinutes: 10_080,
        observedAt: NOW,
      },
    ]);
    const adapter = createClaudeAdapter();
    const viaAdapter = await adapter.readUsageWindows?.({
      VESPIARY_STATUS_LINE_FILE: out,
    });
    assert.equal(viaAdapter?.length, 2);
  });

  it('keeps the last saved windows when an input has none, and never fails', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'vespiary-status-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const out = join(dir, 'status-line.json');
    await writeFile(out, '{"observedAt":1,"windows":[]}');
    const noLimits = await run('{"model":{}}', out);
    assert.equal(noLimits, '\n');
    const garbage = await run('not json', out);
    assert.equal(garbage, '\n');
    const kept = await readFile(out, 'utf8');
    assert.equal(kept, '{"observedAt":1,"windows":[]}');
    await writeFile(out, '{"observedAt":"x"}');
    const malformed = await readStatusLineWindows({
      VESPIARY_STATUS_LINE_FILE: out,
    });
    assert.deepEqual(malformed, []);
    const none = await readStatusLineWindows({});
    assert.deepEqual(none, []);
  });

  it('runs through the stable CLI entry without PATH', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'vespiary-status-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const out = join(dir, 'status-line.json');
    const [node, cli] = hookEntry(dir);
    const child = promisify(execFile)(
      node,
      [cli, 'status-line', '--out', out],
      { env: {}, timeout: 10_000 }
    );
    child.child.stdin?.end(
      JSON.stringify({
        rate_limits: { five_hour: { used_percentage: 7 } },
      })
    );
    const { stdout } = await child;
    assert.equal(stdout, '5h 7%\n');
    const windows = await readStatusLineWindows({
      VESPIARY_STATUS_LINE_FILE: out,
    });
    assert.equal(windows[0]?.usedPercent, 7);
  });
});
