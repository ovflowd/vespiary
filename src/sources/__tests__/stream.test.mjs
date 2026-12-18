import assert from 'node:assert/strict';
import { mkdtempDisposable, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { runCommand } from '#core/process.mjs';

import { runToFile } from '../stream.mjs';

describe('source tool runs', () => {
  it('kill a command writing to a file, or collecting output, once aborted', async () => {
    await using dir = await mkdtempDisposable(join(tmpdir(), 'stream-'));
    const outFile = join(dir.path, 'out');
    const env = { PATH: process.env.PATH ?? '' };

    const streamed = runToFile('yes', [], {
      env,
      timeoutMs: 60_000,
      outFile,
      signal: AbortSignal.timeout(100),
    });
    const ran = runCommand('sleep', ['60'], {
      env,
      timeoutMs: 60_000,
      signal: AbortSignal.timeout(100),
    });

    const [first, second] = await Promise.all([streamed, ran]);
    assert.notEqual(first.code, 0);
    assert.notEqual(second.code, 0);
    const written = await stat(outFile);
    assert.ok(written.size > 0);
  });
});
