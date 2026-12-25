import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { pathExists, readJson, writeJsonAtomic } from '#core/fs.mjs';
import { authorize } from '#mcp/tool-decision.mjs';
import {
  createExecutorHarness,
  createSourceRepo,
  isAlive,
  waitForState,
} from '#test/executor.mjs';
import { waitUntil } from '#test/wait.mjs';

import { STOP_FILE } from '../constants.mjs';
import { isProcessAlive, processStartTime } from '../proc.mjs';
import { stateFile } from '../state.mjs';

/** @import { PidInfo } from '../types.d.ts' */

/**
 * @param {Awaited<ReturnType<typeof createExecutorHarness>>} h
 * @param {Record<string, string>} agentEnv
 * @param {number} [maxAttempts]
 */
async function startLongJob(h, agentEnv, maxAttempts = 3) {
  const source = await createSourceRepo();
  h.track(source);
  await h.agentEnv(agentEnv);
  await h.services.projects.create({
    name: 'demo',
    sourceKind: 'path',
    source,
  });
  return h.services.queue.enqueue(
    {
      project: 'demo',
      title: 'Long',
      prompt: 'x',
      provider: 'claude',
      maxAttempts,
    },
    { by: 'test' }
  );
}

/**
 * @param {Awaited<ReturnType<typeof createExecutorHarness>>} h
 * @param {string} jobId
 */
async function pidInfo(h, jobId) {
  const file = h.paths.job(jobId).pidfile;
  await waitUntil(
    async () => {
      const raw = await readJson(file, null);
      const info = /** @type {PidInfo | null} */ (raw);
      return Boolean(info?.agentPid);
    },
    { what: 'agent pid' }
  );
  const info = await readJson(file, null);
  return /** @type {PidInfo} */ (info);
}

describe('executor restart', () => {
  it('keeps agents running across a daemon restart and reattaches to them', async t => {
    const h = await createExecutorHarness();
    const pause = join(h.paths.home, 'pause');
    await writeFile(pause, '');
    const job = await startLongJob(h, { FAKE_AGENT_PAUSE_FILE: pause });
    const first = h.executor();
    const second = h.executor();
    t.after(async () => {
      await first.stop();
      await second.stop();
      await h.cleanup();
    });
    await first.start();
    await waitForState(h.services, job.id, ['running']);
    const info = await pidInfo(h, job.id);
    await waitUntil(
      async () => {
        const current = await h.services.usage.totals({ jobId: job.id });
        return current.records > 0;
      },
      { what: 'usage before reattaching', timeoutMs: 45000 }
    );
    await first.stop();
    assert.ok(isAlive(info.pid), 'the wrapper outlives the executor');
    assert.ok(
      isAlive(/** @type {number} */ (info.agentPid)),
      'the agent outlives the executor'
    );
    // Left by a daemon that crashed while the job was frozen. The pause limit
    // must not stop the job before recovery had its turn.
    const file = stateFile(h.paths, job.id);
    const state = await readJson(file, null);
    const catalogRoot = join(h.paths.job(job.id).dir, 'catalog');
    await mkdir(catalogRoot);
    await writeFile(join(catalogRoot, 'gate'), '');
    await writeJsonAtomic(file, {
      ...state,
      memoryPausedAt: 1,
      catalogRoot,
      catalogServers: [
        {
          revision: 'v1',
          server: { name: 'docs', tools: [{ name: 'read', policy: 'allow' }] },
        },
      ],
    });

    await second.start();
    const allowed = await authorize(catalogRoot, 'docs', 'read', {});
    assert.equal(allowed, true, 'its MCP calls are answered again');
    const status = await second.status();
    assert.deepEqual(
      status.jobs.map(entry => [entry.id, entry.pid]),
      [[job.id, info.pid]]
    );
    await rm(pause);
    const done = await waitForState(h.services, job.id, [
      'succeeded',
      'failed',
      'parked',
    ]);
    assert.equal(done.state, 'succeeded', done.error ?? '');
    assert.equal(done.attempts, 0, 'no failed attempt: the agent ran once');
    const usage = await h.services.usage.summary({ jobId: job.id });
    assert.equal(usage[0]?.inputTokens, 1500);
    assert.equal(usage[0]?.records, 1);
  });

  it('restarts a stale Claude job with fresh hooks without consuming its only attempt', async t => {
    const h = await createExecutorHarness();
    const job = await startLongJob(h, { FAKE_AGENT_SLEEP_MS: '2000' }, 1);
    const first = h.executor({ monitorMs: 60_000 });
    const second = h.executor({ monitorMs: 300 });
    t.after(async () => {
      await first.stop();
      await second.stop();
      await h.cleanup();
    });
    await first.start();
    await waitForState(h.services, job.id, ['running']);
    await pidInfo(h, job.id);
    await first.stop();
    const path = join(h.paths.job(job.id).dir, 'claude-settings.json');
    await writeFile(
      path,
      '{"hooks":{"PreToolUse":[{"hooks":[{"command":"/retired/node /retired/cli"}]}]}}'
    );
    await second.start();
    await waitUntil(
      async () => {
        const settings = await readFile(path, 'utf8').catch(() => '');
        return (
          settings.includes('gate --scope job') &&
          !settings.includes('/retired')
        );
      },
      { what: 'fresh job hooks' }
    );
    const done = await waitForState(h.services, job.id, [
      'succeeded',
      'failed',
      'parked',
    ]);
    assert.equal(done.state, 'succeeded', done.error ?? '');
    assert.equal(done.attempts, 0);
  });

  it('settles a job that finished while the daemon was down', async t => {
    const h = await createExecutorHarness();
    const job = await startLongJob(h, { FAKE_AGENT_SLEEP_MS: '300' });
    const first = h.executor();
    const second = h.executor();
    t.after(async () => {
      await first.stop();
      await second.stop();
      await h.cleanup();
    });
    await first.start();
    await waitForState(h.services, job.id, ['running']);
    await first.stop();
    await waitUntil(() => pathExists(h.paths.job(job.id).status), {
      what: 'status.json',
    });
    const running = await h.services.jobs.get(job.id);
    assert.equal(running.state, 'running');
    await second.start();
    const done = await waitForState(h.services, job.id, [
      'succeeded',
      'failed',
      'parked',
    ]);
    assert.equal(done.state, 'succeeded');
    assert.equal(done.resultSummary, 'Done: all good.');
  });

  it('waits for a check in flight on stop and leaves a job that ended to the next start', async t => {
    const h = await createExecutorHarness();
    const job = await startLongJob(h, { FAKE_AGENT_SLEEP_MS: '300' });
    // Only `check()` runs the monitor, so it is the one check in flight.
    const first = h.executor({ monitorMs: 60_000 });
    const second = h.executor();
    t.after(async () => {
      await first.stop();
      await second.stop();
      await h.cleanup();
    });
    await first.start();
    await waitForState(h.services, job.id, ['running']);
    await waitUntil(() => pathExists(h.paths.job(job.id).status), {
      what: 'status.json',
    });
    let checked = false;
    const check = (async () => {
      await first.check();
      checked = true;
    })();
    await first.stop();
    assert.ok(checked, 'stop() waits for the check');
    await check;
    const left = await pathExists(stateFile(h.paths, job.id));
    assert.ok(left, 'a stopping executor starts finishing nothing');
    const running = await h.services.jobs.get(job.id);
    assert.equal(running.state, 'running');

    await second.start();
    const done = await waitForState(h.services, job.id, [
      'succeeded',
      'failed',
      'parked',
    ]);
    assert.equal(done.state, 'succeeded', done.error ?? '');
  });

  for (const [name, signal, saved, state, reason] of /** @type {const} */ ([
    [
      'died with the machine',
      'SIGKILL',
      { launchedAt: 1 },
      'requeued',
      'connection',
    ],
    [
      'died while only the daemon was down',
      'SIGKILL',
      {},
      'parked',
      'attempts',
    ],
    ['were stopped with the machine', 'SIGTERM', {}, 'requeued', 'connection'],
    [
      'were stopped at its time limit',
      'SIGTERM',
      { timeoutAt: 1 },
      'parked',
      'attempts',
    ],
  ])) {
    it(`${state === 'requeued' ? 'keeps' : 'uses up'} the only attempt of a job whose processes ${name}`, async t => {
      const h = await createExecutorHarness();
      // The wrapper writes the real time into its status.
      h.clock.advance(Date.now() - h.clock.now());
      const job = await startLongJob(h, { FAKE_AGENT_SLEEP_MS: '30000' }, 1);
      const first = h.executor();
      const second = h.executor();
      t.after(async () => {
        await first.stop();
        await second.stop();
        await h.cleanup();
      });
      await first.start();
      await waitForState(h.services, job.id, ['running']);
      const info = await pidInfo(h, job.id);
      await first.stop();
      const file = stateFile(h.paths, job.id);
      const left = await readJson(file, null);
      await writeJsonAtomic(file, { ...left, ...saved });
      process.kill(info.pid, signal);
      if (signal === 'SIGKILL') {
        process.kill(-(/** @type {number} */ (info.agentPid)), signal);
      }
      await waitUntil(
        async () =>
          !isAlive(info.pid) && !isAlive(/** @type {number} */ (info.agentPid)),
        {
          what: 'processes to die',
        }
      );
      const statusLeft = await pathExists(h.paths.job(job.id).status);
      assert.equal(statusLeft, signal === 'SIGTERM');

      await second.start();
      const ends = () => [
        ...h.eventsOf('job.requeued'),
        ...h.eventsOf('job.parked'),
      ];
      await waitUntil(async () => ends().length > 0, {
        what: 'the job to end',
      });
      const [{ type, data }] = ends();
      assert.equal(type, `job.${state}`);
      assert.equal(data?.reason, reason);
      assert.equal(data?.attempts, state === 'requeued' ? 0 : 1);
    });
  }

  for (const missing of [false, true]) {
    it(`never signals a stale pidfile's bystander with a ${missing ? 'missing' : 'mismatched'} start time`, async t => {
      const h = await createExecutorHarness();
      const job = await startLongJob(h, { FAKE_AGENT_SLEEP_MS: '30000' }, 1);
      const first = h.executor();
      const second = h.executor();
      const bystander = spawn('sleep', ['30'], {
        detached: true,
        stdio: 'ignore',
      });
      t.after(async () => {
        bystander.kill('SIGKILL');
        await first.stop();
        await second.stop();
        await h.cleanup();
      });
      await first.start();
      await waitForState(h.services, job.id, ['running']);
      const info = await pidInfo(h, job.id);
      await first.stop();
      process.kill(-info.pid, 'SIGKILL');
      process.kill(-(/** @type {number} */ (info.agentPid)), 'SIGKILL');
      const pid = /** @type {number} */ (bystander.pid);
      const reused = await processStartTime(pid);
      await writeFile(
        h.paths.job(job.id).pidfile,
        JSON.stringify({
          ...info,
          pid,
          startTime: missing ? null : (reused ?? 0) + 1000,
          agentPid: pid,
          agentStartTime: null,
        })
      );
      await h.services.queue.cancel(job.id, { by: 'test' });

      await second.start();
      if (missing) {
        await waitUntil(
          () => pathExists(join(h.paths.job(job.id).dir, STOP_FILE)),
          { what: 'a cooperative stop request' }
        );
        assert.ok(isAlive(pid));
        return;
      }
      // Once released, the job's kill timer is gone: nothing can signal the pid
      // any more.
      await waitUntil(
        async () => {
          const left = await pathExists(stateFile(h.paths, job.id));
          const status = await second.status();
          return !left && status.jobs.length === 0;
        },
        { what: 'the stale job to be cleaned up and released' }
      );
      assert.equal(bystander.exitCode, null);
      assert.equal(bystander.signalCode, null);
      const alive = await isProcessAlive(pid, reused);
      assert.ok(alive, 'a process that only reuses the pid is left alone');
    });
  }
  it('requeues a job the daemon was still preparing when it stopped', async t => {
    const h = await createExecutorHarness();
    const job = await startLongJob(h, {}, 1);
    const executor = h.executor();
    t.after(async () => {
      await executor.stop();
      await h.cleanup();
    });
    const leased = await h.services.queue.lease({ nodeId: h.nodeId });
    assert.equal(leased?.id, job.id);
    await executor.start();
    const done = await waitForState(h.services, job.id, [
      'succeeded',
      'failed',
      'parked',
    ]);
    assert.equal(done.state, 'succeeded');
    assert.equal(done.attempts, 0, 'its only attempt is left');
    const output = await readFile(h.paths.job(job.id).output, 'utf8');
    assert.match(output, /"type":"args"/);
  });
});
