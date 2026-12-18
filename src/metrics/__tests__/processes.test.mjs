import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtempDisposable, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { createPaths } from '#core/paths.mjs';
import { processStartTime } from '#executor/proc.mjs';
import { stateDir, stateFile } from '#executor/state.mjs';
import { requiresProc } from '#test/host.mjs';

import { createProcessSampler } from '../processes.mjs';

describe('process sampling', () => {
  it("measures a running job's process tree and its worktree", async () => {
    await using temp = await mkdtempDisposable(
      join(tmpdir(), 'vespiary-metrics-')
    );
    using child = spawn(
      process.execPath,
      ['-e', "process.stdout.write('ready'); setTimeout(() => {}, 60_000)"],
      { stdio: ['ignore', 'pipe', 'ignore'] }
    );
    await once(child.stdout, 'data');
    const paths = createPaths(temp.path);
    const jobId = 'j_metrics1';
    const files = paths.job(jobId);
    const worktree = join(temp.path, 'wt');
    await mkdir(files.dir, { recursive: true });
    await mkdir(stateDir(paths), { recursive: true });
    await mkdir(worktree);
    await writeFile(join(worktree, 'data.bin'), Buffer.alloc(64 * 1024, 1));
    await writeFile(
      stateFile(paths, jobId),
      JSON.stringify({
        phase: 'launched',
        launcher: 'detached',
        workspace: { cwd: worktree },
      })
    );
    const pid = /** @type {number} */ (child.pid);
    const startTime = await processStartTime(pid);
    await writeFile(files.pidfile, JSON.stringify({ pid, startTime }));

    let now = 1_000;
    const sampler = createProcessSampler({ paths, now: () => now });
    const first = await sampler.sample();
    const unavailable = await requiresProc();
    if (unavailable) {
      assert.deepEqual(first, { jobs: [], orchestrator: null });
      return;
    }
    assert.equal(first.jobs.length, 1);
    assert.equal(first.jobs[0]?.id, jobId);
    assert.equal(first.jobs[0]?.cpuPct, null, 'a rate needs two readings');
    assert.ok((first.jobs[0]?.rssBytes ?? 0) > 1024 * 1024);
    assert.ok((first.jobs[0]?.diskBytes ?? 0) >= 64 * 1024);
    assert.equal(first.orchestrator, null);
    now += 200;
    const second = await sampler.sample();
    assert.ok((second.jobs[0]?.cpuPct ?? -1) >= 0);
  });

  it('skips jobs that are not launched', async () => {
    await using temp = await mkdtempDisposable(
      join(tmpdir(), 'vespiary-metrics-')
    );
    const paths = createPaths(temp.path);
    await mkdir(stateDir(paths), { recursive: true });
    await writeFile(
      stateFile(paths, 'j_preparing'),
      JSON.stringify({ phase: 'preparing', launcher: null, workspace: null })
    );
    const sampler = createProcessSampler({ paths });
    const result = await sampler.sample();
    assert.deepEqual(result, { jobs: [], orchestrator: null });
  });
});
