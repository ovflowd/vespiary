import assert from 'node:assert/strict';
import { mkdir, mkdtempDisposable, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { readJson, writeJsonAtomic } from '#core/fs.mjs';
import { createPaths } from '#core/paths.mjs';
import { RESULT_TEXT_MAX } from '#services/constants.mjs';

import { LAUNCH_FILE } from '../constants.mjs';
import { clearScratch, readResultFile, runExecWrapper } from '../wrapper.mjs';

it('preserves the shared commit message while clearing scratch', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'vsp-message-'));
  const message = join(dir.path, 'commit-message');
  const other = join(dir.path, 'other');
  await writeFile(message, 'Subject', { mode: 0o600 });
  await writeFile(other, 'discard');
  await clearScratch(dir.path);
  const saved = await readResultFile(message);
  const discarded = await readResultFile(other);
  assert.equal(saved, 'Subject');
  assert.equal(discarded, '');
});

describe('result file', () => {
  it('reads a regular file, capped at what a result keeps', async () => {
    await using dir = await mkdtempDisposable(join(tmpdir(), 'vsp-result-'));
    const file = join(dir.path, 'result.md');

    await writeFile(file, 'x'.repeat(RESULT_TEXT_MAX * 5));
    const text = await readResultFile(file);

    assert.equal(text.length, RESULT_TEXT_MAX * 4);
    const missing = await readResultFile(join(dir.path, 'missing.md'));

    assert.equal(missing, '');
  });

  it(
    'never follows a symlink the agent left in its place',
    {
      skip: process.platform === 'win32' && 'symlinks need privileges',
    },
    async () => {
      await using dir = await mkdtempDisposable(join(tmpdir(), 'vsp-result-'));
      const secret = join(dir.path, 'master.key');
      const file = join(dir.path, 'result.md');

      await writeFile(secret, 'secret');
      await symlink(secret, file);
      const text = await readResultFile(file);

      assert.equal(text, '');
    }
  );
});

for (const stage of ['setup', 'agent']) {
  it(`finishes ${stage} while a background process with redirected streams runs`, async () => {
    await using dir = await mkdtempDisposable(join(tmpdir(), 'vsp-wrapper-'));
    const home = dir.path;
    const jobId = 'background';
    const files = createPaths(home).job(jobId);
    const command = 'sleep 3 </dev/null >/dev/null 2>&1 & exit 0';
    const timeoutMs = 1000;
    await mkdir(files.dir, { recursive: true });
    await writeJsonAtomic(join(files.dir, LAUNCH_FILE), {
      version: 1,
      jobId,
      attempt: 'first',
      provider: 'claude',
      parser: 'claude',
      model: null,
      command: '/bin/sh',
      args: ['-c', stage === 'agent' ? command : 'exit 0'],
      cwd: home,
      stdin: 'ignore',
      timeoutMs,
      setup: stage === 'setup' ? { command, env: [], timeoutMs } : null,
    });

    const code = await runExecWrapper({ home, jobId, env: {} });
    const status = await readJson(files.status, null);
    assert.equal(status.reason, 'exit');
    assert.equal(code, 0);
  });
}

it('turns an otherwise successful launch into a failure on a blocking hook', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'vsp-pre-push-'));
  const home = dir.path;
  const jobId = 'hooks';
  const files = createPaths(home).job(jobId);
  await mkdir(files.scratch, { recursive: true });
  await writeJsonAtomic(join(files.dir, LAUNCH_FILE), {
    version: 1,
    jobId,
    attempt: 'first',
    provider: 'claude',
    parser: 'claude',
    model: null,
    command: process.execPath,
    args: ['-e', 'process.exit(0)'],
    cwd: home,
    stdin: 'ignore',
    timeoutMs: 10000,
    shared: true,
    prePush: [{ command: [process.execPath, '-e', 'process.exit(1)'] }],
  });
  const mask = process.umask();
  try {
    const code = await runExecWrapper({ home, jobId, env: {} });
    const status = await readJson(files.status, null);
    assert.equal(code, 1);
    assert.equal(status.exitCode, 1);
  } finally {
    process.umask(mask);
  }
});
