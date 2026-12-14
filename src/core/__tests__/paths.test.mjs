import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { createPaths, ensureHomeDirs, resolveHome } from '../paths.mjs';

describe('paths', () => {
  it('resolves VESPIARY_HOME, then XDG_DATA_HOME, then ~/.local/share', () => {
    assert.equal(resolveHome({ VESPIARY_HOME: '/data/v' }), '/data/v');
    assert.equal(resolveHome({ XDG_DATA_HOME: '/x' }), '/x/vespiary');
    assert.equal(
      resolveHome({ HOME: '/home/u' }),
      '/home/u/.local/share/vespiary'
    );
  });

  it('lays out the home directory', () => {
    const paths = createPaths('/v');
    assert.equal(paths.socket, '/v/run/vespiary.sock');
    assert.equal(paths.db, '/v/vespiary.db');
    assert.equal(paths.worktree('demo', 'j_1'), '/v/worktrees/demo/j_1');
    assert.equal(paths.repo('demo'), '/v/repos/demo');
    const job = paths.job('j_1');
    assert.equal(job.output, '/v/jobs/j_1/output.jsonl');
    assert.equal(job.status, '/v/jobs/j_1/status.json');
    assert.equal(job.scratch, '/v/jobs/j_1/scratch');
  });

  it('creates only the top-level directories something uses', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'vsp-paths-'));
    try {
      await ensureHomeDirs(createPaths(dir));
      const entries = await readdir(dir);
      assert.deepEqual(entries.toSorted(), [
        'files',
        'jobs',
        'logs',
        'orchestrator',
        'repos',
        'run',
        'worktrees',
      ]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('refuses path traversal in segments', () => {
    const paths = createPaths('/v');
    assert.throws(() => paths.job('../etc'), TypeError);
    assert.throws(() => paths.repo('a/b'), TypeError);
    assert.throws(() => paths.worktree('ok', '..'), TypeError);
  });
});
