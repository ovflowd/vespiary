/** @import { LeaseRequest } from '#cluster/types.d.ts' */
/** @import {PoolSnapshot} from '../index.mjs' */
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';

import { writeJsonAtomic } from '#core/atomic-write.mjs';
import { STOP_FILE } from '#executor/constants.mjs';
import { newTrackedJob } from '#executor/job-files.mjs';
import { fill } from '#executor/leasing.mjs';
import { waitingForMemory } from '#executor/limits.mjs';
import { heartbeat, monitor } from '#executor/monitor.mjs';
import { createRuntime } from '#executor/runtime.mjs';
import { START_LIMIT_MS, watchStarts } from '#executor/stall.mjs';
import { freshState } from '#executor/state.mjs';
import { createExecutorHarness } from '#test/executor.mjs';
import { createProject } from '#test/services.mjs';

import {
  liveCapacity,
  setPoolReason,
  sliceHint,
  updatePool,
} from '../index.mjs';
import {
  growing,
  poolSlots,
  jobCeiling,
  poolHeadroom,
  resolveMemory,
} from '../model.mjs';
import { pressureOrder, relievePressure } from '../pressure.mjs';

const gib = 2 ** 30;
const host = { total: 16 * gib, available: 12 * gib };
const pool = 12 * gib;
const reserve = 1.6 * gib;

it('compares CPU admission inputs at host scope', async t => {
  await using harness = await createExecutorHarness();
  const runtime = createRuntime(
    harness.ctx,
    {},
    {
      /** No external lease to release. */
      release() {},
    }
  );
  t.mock.method(os, 'availableParallelism', () => 1);
  const cpus = os.cpus()[0];
  assert.ok(cpus);
  const hostCpus = t.mock.method(os, 'cpus', () => [cpus]);
  const loadavg = t.mock.method(os, 'loadavg', () => [0, 0, 0]);
  for (const [count, load, slots] of [
    [32, 22.13, 26],
    [32, 49, 0],
    [1, 2, 0],
    [0, 22.13, 2],
  ]) {
    hostCpus.mock.mockImplementation(() => Array(count).fill(cpus));
    loadavg.mock.mockImplementation(() => [load, 0, 0]);
    const snapshot = await updatePool(runtime, 2);
    assert.equal(snapshot.offered.free, 1);
    assert.equal(snapshot.slots.cpu, slots, `${count} host CPUs, load ${load}`);
  }
});

it('keeps agent details in deferred and running capacity rows', async () => {
  await using harness = await createExecutorHarness();
  const project = await createProject(harness.services);
  await harness.services.queue.enqueue(
    { title: 'Build', project: project.id, prompt: 'Build' },
    { by: 'test' }
  );
  const lease = await harness.services.queue.lease({ nodeId: 'n1' });
  assert.ok(lease);
  const job = {
    ...lease,
    accountId: 'team-west',
    effort: /** @type {const} */ ('high'),
  };
  const runtime = createRuntime(harness.ctx, {}, { release() {} });
  runtime.deferred.set(job.id, job);
  const deferred = await updatePool(runtime, 2);
  runtime.deferred.delete(job.id);
  runtime.tracked.set(
    job.id,
    newTrackedJob(harness.clock, job, freshState(job))
  );
  const running = await updatePool(runtime, 2);
  for (const snapshot of [deferred, running]) {
    const [row] = snapshot.jobs;
    assert.equal(row.accountId, 'team-west');
    assert.equal(row.effort, 'high');
    assert.equal(row.leaseNode, 'n1');
  }
});

for (const cores of [1.5, 2]) {
  it(`takes other jobs after the watchdog returns a preparation lease (${cores} cores)`, async () => {
    await using harness = await createExecutorHarness();
    const project = await createProject(harness.services);
    const { queue } = harness.services;
    const input = { project: project.id, prompt: 'x', cpu: { cores } };
    await queue.enqueue({ ...input, title: 'Stuck' }, { by: 'test' });
    const job = await queue.lease({ nodeId: 'n1' });
    assert.ok(job);
    const next = await queue.enqueue(
      { ...input, title: 'Next', priority: 1 },
      { by: 'test' }
    );
    const runtime = createRuntime(
      harness.ctx,
      {
        getSlice: async () => null,
        sampleSlice: async () => [null, null, null],
        sampleCapacityHost: async () => ({
          memory: { total: 32 * gib, available: 24 * gib },
          psi: 0,
          cpus: 2,
          load: 0,
        }),
      },
      { release() {} }
    );
    const item = newTrackedJob(harness.clock, job, freshState(job));
    runtime.tracked.set(job.id, item);
    const starting = await updatePool(runtime, 3);
    assert.equal(starting.reason, 'Job starting');

    assert.equal(starting.offered.free, 2 - cores);
    await watchStarts(runtime, harness.clock.now());
    harness.clock.advance(START_LIMIT_MS + 1);
    await watchStarts(runtime, harness.clock.now());
    assert.equal(item.stopping, 'lost');
    const given = await updatePool(runtime, 3);
    assert.equal(given.reason, null);
    const lease = await queue.lease({ nodeId: 'n1', cpu: given.offered });
    assert.equal(lease?.id, next.id);
    assert.equal(given.offered.free, 2);

    // Its next lease waits until that preparation ends.
    runtime.deferred.set(job.id, job);
    const waiting = await updatePool(runtime, 3);
    assert.equal(waiting.reason, null);
    assert.equal(waiting.offered.free, 2 - cores);

    // A wrapper can be launching even before its pid arrives.
    runtime.deferred.clear();
    item.state.phase = 'launched';
    const stopping = await updatePool(runtime, 3);
    assert.equal(stopping.offered.free, 2 - cores);
  });
}

it('admits more light jobs under the same pool cap', () => {
  const light = {
    current: gib,
    anonymous: gib,
    estimate: 2 * gib,
    ceiling: 6 * gib,
    growing: false,
  };
  const heavy = { ...light, current: 5 * gib };
  const roomyHost = { total: 28 * gib, available: 26 * gib };
  const lightHeadroom = poolHeadroom(
    roomyHost,
    { max: pool, reserve, sliceUsage: 3 * gib },
    [light, light, light]
  );
  const heavyHeadroom = poolHeadroom(
    roomyHost,
    { max: pool, reserve, sliceUsage: 10 * gib },
    [heavy, heavy]
  );
  assert.equal(Math.floor(lightHeadroom.free / light.estimate), 4);
  assert.equal(Math.floor(heavyHeadroom.free / light.estimate), 1);
});

it('charges launch reservations and unknown cgroups while preserving host headroom', () => {
  const starting = {
    current: gib,
    anonymous: gib,
    estimate: 2 * gib,
    ceiling: 6 * gib,
    growing: true,
  };
  const unknown = { ...starting, current: null, growing: false };
  const reading = poolHeadroom(
    { ...host, available: 9 * gib },
    { max: pool, reserve: 2 * gib, sliceUsage: 2 * gib },
    [starting, unknown]
  );
  assert.deepEqual(reading, {
    used: 2 * gib,
    reserved: 7 * gib,
    poolFree: 3 * gib,
    free: 0,
  });
});

it('does not credit reclaimable cache against host memory reservations', () => {
  const reading = { total: 10 * gib, available: 8 * gib };
  const limits = { max: 12 * gib, reserve: gib, sliceUsage: 6 * gib };
  const job = {
    current: 6 * gib,
    anonymous: 0,
    estimate: 6 * gib,
    ceiling: 6 * gib,
    growing: false,
  };
  assert.ok(poolHeadroom(reading, limits, [job]).free < job.estimate);
  assert.ok(
    poolHeadroom(reading, limits, [{ ...job, anonymous: null }]).free <
      job.estimate
  );
  assert.equal(
    poolHeadroom({ ...reading, available: 4 * gib }, limits, [
      { ...job, anonymous: 6 * gib },
    ]).free,
    3 * gib
  );
});

it('resolves absolute and percent limits and keeps old configured ceilings', () => {
  assert.equal(resolveMemory('75%', host.total), pool);
  assert.equal(resolveMemory('8G', host.total), 8 * gib);
  assert.equal(jobCeiling('6G', 10 * gib), 6 * gib);
  assert.equal(jobCeiling(null, 10 * gib), 5 * gib);
});

it('throttles the largest low priority unit before pausing the one with least progress', () => {
  const base = {
    projectId: 'p',
    title: 'Build',
    provider: 'codex',
    model: null,
    effort: null,
    accountId: null,
    leaseNode: null,
    startedAt: null,
    current: gib,
    peak: gib,
    estimate: gib,
    ceiling: 4 * gib,
    softLimit: null,
    unreclaimable: null,
    growth: 0,
    held: false,
    stalled: false,
    ramping: false,
    paused: false,
  };
  const jobs = [
    { ...base, id: 'large', priority: 1, progress: 5, current: 3 * gib },
    { ...base, id: 'new', priority: 1, progress: 0 },
    { ...base, id: 'important', priority: 2, progress: 0, current: 4 * gib },
  ];
  assert.equal(pressureOrder(jobs, false)[0]?.id, 'large');
  assert.equal(pressureOrder(jobs, true)[0]?.id, 'new');
});

it('holds admission while throttling, freezes once and thaws after recovery', async () => {
  await using harness = await createExecutorHarness();
  const project = await createProject(harness.services);
  const bin = join(harness.paths.home, 'bin');
  const log = join(bin, 'memory-controls');
  await writeFile(
    join(bin, 'systemctl'),
    `#!/bin/sh\nprintf '%s\\n' "$*" >> "${log}"\n`,
    { mode: 0o700 }
  );
  const runtime = createRuntime(
    harness.ctx,
    { env: { PATH: bin } },
    { /** No external lease to release. */ release() {} }
  );
  const jobs = [];
  for (const [title, current, progress, priority] of [
    /** @type {const} */ (['Heavy', 3 * gib, 55, 1]),
    /** @type {const} */ (['Short', gib, 2, 1]),
    /** @type {const} */ (['Finalizing', 4 * gib, 0, 0]),
  ]) {
    await harness.services.queue.enqueue(
      { title, project: project.id, prompt: title },
      { by: 'test' }
    );
    const job = await harness.services.queue.lease({
      nodeId: 'n1',
      memory: { free: 8 * gib, ceiling: 4 * gib, auto: false },
    });
    assert.ok(job);
    const item = newTrackedJob(harness.clock, job, freshState(job));
    item.state.launcher = 'systemd';
    item.finishing = title === 'Finalizing';
    runtime.tracked.set(job.id, item);
    jobs.push({
      id: job.id,
      title,
      projectId: project.id,
      current,
      peak: current,
      progress,
      priority,
      estimate: gib,
      ceiling: 4 * gib,
      softLimit: gib,
      unreclaimable: current / 4,
      growth: 0,
      held: false,
      stalled: false,
      ramping: false,
      paused: false,
    });
  }
  const snapshot = /** @type {PoolSnapshot} */ ({
    jobs,
    at: harness.clock.now(),
    left: gib,
    growthRoom: 0,
    pressure: true,
    reason: 'Memory pressure',
  });
  await relievePressure(runtime, snapshot);
  await relievePressure(runtime, snapshot);
  assert.equal(
    jobs.some(job => job.paused),
    false
  );
  harness.clock.advance(15_000);
  snapshot.at = harness.clock.now();
  await relievePressure(runtime, snapshot);
  assert.equal(jobs.find(job => job.paused)?.title, 'Short');
  snapshot.pressure = false;
  snapshot.reason = null;
  await relievePressure(runtime, snapshot);
  assert.equal(snapshot.reason, 'Paused for memory');
  harness.clock.advance(20_000);
  snapshot.at = harness.clock.now();
  await relievePressure(runtime, snapshot);
  assert.equal(
    jobs.some(job => job.paused),
    false
  );
  const commands = await readFile(log, 'utf8');
  assert.match(commands, /--user freeze vespiary-job-/);
  assert.match(commands, /--user thaw vespiary-job-/);
  assert.ok(commands.indexOf('set-property') < commands.indexOf('freeze'));
});

for (const timeout of [true, false]) {
  it(`thaws and stops a frozen job after its ${timeout ? 'deadline' : 'pause limit'} under sustained pressure`, async () => {
    await using harness = await createExecutorHarness();
    const project = await createProject(harness.services);
    await harness.services.queue.enqueue(
      { title: 'Build', project: project.id, prompt: 'Build' },
      { by: 'test' }
    );
    const job = await harness.services.queue.lease({ nodeId: 'n1' });
    assert.ok(job);
    const files = harness.paths.job(job.id);
    await mkdir(files.dir, { recursive: true });
    const bin = join(harness.paths.home, 'bin');
    const log = join(bin, 'memory-controls');
    await writeFile(
      join(bin, 'systemctl'),
      `#!/bin/sh\nprintf '%s\\n' "$*" >> "${log}"\n`,
      { mode: 0o700 }
    );
    const runtime = createRuntime(
      harness.ctx,
      { env: { PATH: bin } },
      { /** No external lease to release. */ release() {} }
    );
    const now = harness.clock.now();
    const stopAfter = timeout ? 10_000 : 60_000;
    const state = freshState(job);
    Object.assign(state, {
      phase: 'launched',
      launcher: 'systemd',
      timeoutAt: now + (timeout ? 10_000 : 600_000),
      memoryPausedAt: now,
    });
    const item = newTrackedJob(harness.clock, job, state);
    item.pid = { pid: process.pid, startTime: null, agentPid: process.pid };
    runtime.tracked.set(job.id, item);
    runtime.memoryPressureSince = now;
    await harness.services.queue.markRunning(job.id, job.leaseToken, {});
    harness.clock.advance(5_000);
    await monitor(runtime);
    assert.equal(item.stopping, null);
    assert.equal(state.memoryPausedAt, now);

    await heartbeat(runtime);
    harness.clock.advance(stopAfter - 5_000);
    await heartbeat(runtime);
    await monitor(runtime);
    const reason = timeout ? 'timeout' : 'memory-pause';
    assert.equal(item.stopping, reason);
    assert.equal(state.memoryPausedAt, undefined);
    const commands = await readFile(log, 'utf8');
    assert.match(commands, /--user thaw vespiary-job-/);
    await Promise.all(runtime.inflight);
    const request = await readFile(join(files.dir, STOP_FILE), 'utf8');
    assert.equal(request.trim(), reason);

    await writeJsonAtomic(files.status, {
      attempt: state.attempt,
      exitCode: 1,
      signal: null,
      reason: 'timeout',
      error: null,
      isError: true,
      sessionId: null,
      resultText: '',
      usage: [],
      startedAt: now,
      finishedAt: harness.clock.now(),
    });
    runtime.flags.running = true;
    await monitor(runtime);
    await Promise.all(runtime.inflight);
    const finished = await harness.services.jobs.get(job.id);
    assert.ok(!['leased', 'running'].includes(finished.state));
    assert.match(
      finished.error ?? '',
      timeout ? /timed out/ : /memory pressure persisted/
    );
  });
}

it('admits a 3 GiB job with five measured jobs and no pool slice', () => {
  const estimate = 3 * gib;
  const jobs = [0.5, 0.6, 0.7, 0.7, 4.4].map(size => ({
    current: Math.round(size * gib),
    anonymous: Math.round(size * gib),
    estimate,
    ceiling: 17.5 * gib,
    growing: false,
  }));
  const reading = poolHeadroom(
    { total: 47 * gib, available: 25 * gib },
    { max: 35 * gib, reserve: Math.floor(4.7 * gib), sliceUsage: null },
    jobs
  );
  assert.equal(reading.reserved, 0);
  assert.equal(Math.floor(reading.free / estimate), 6);
  assert.deepEqual(
    poolSlots(reading.poolFree, estimate, {
      cpu: 19,
      limit: 8,
      running: jobs.length,
    }),
    {
      memory: 9,
      cpu: 19,
      limit: 3,
    }
  );
});

it('holds growth only in the first two minutes before reaching the estimate', () => {
  assert.equal(growing(0, 119999, gib, 3 * gib), true);
  assert.equal(growing(0, 120000, gib, 3 * gib), false);
  assert.equal(growing(0, 30000, 3 * gib, 3 * gib), false);
  assert.equal(growing(null, 30000, 0, 3 * gib), false);
});

it('tells waiting jobs when memory holds every new start', () => {
  const services = {};
  const runtime = /** @type {any} */ ({ ctx: { services } });
  for (const [reason, waits] of /** @type {const} */ ([
    ['Memory pressure', true],
    ['CPU load', false],
    ['Job held by its memory limit', true],
    ['Job starting', false],
    ['Paused for memory', true],
    [null, false],
    ['Insufficient memory', true],
  ])) {
    setPoolReason(runtime, reason);
    assert.equal(waitingForMemory.has(/** @type {any} */ (services)), waits);
  }
});

it('says that the next job waits for CPU cores', async () => {
  await using harness = await createExecutorHarness();
  const runtime = createRuntime(
    harness.ctx,
    {
      getSlice: async () => null,
      sampleSlice: async () => [null, null, null],
      sampleCapacityHost: async () => ({
        memory: host,
        psi: 0,
        cpus: 2,
        load: 0,
      }),
    },
    { release() {} }
  );
  Object.assign(runtime.flags, { running: true, ready: true });
  /**
   * Gives no job, as its cores are reserved.
   *
   * @param {LeaseRequest} request - What the node asks with
   * @returns {Promise<null>} No job
   */
  runtime.queue.lease = async request => {
    request.cpuBlocked?.();
    return null;
  };
  await fill(runtime);
  assert.equal(
    liveCapacity.get(harness.ctx.services)?.reason,
    'Insufficient CPU'
  );
});

it('identifies the manager to check for missing slice enforcement', () => {
  assert.match(
    sliceHint(true, 'auto'),
    /vespiary-agents.slice and vespiary-memory.socket/
  );
  assert.match(sliceHint(false, 'auto'), /systemctl --user/);
  assert.match(sliceHint(false, 'detached'), /Detached/);
});

it('explains missing slice enforcement when auto falls back to detached jobs', async () => {
  await using harness = await createExecutorHarness();
  await harness.services.settings.update('executor', { launcher: 'auto' });
  const bin = join(harness.paths.home, 'bin');
  await writeFile(join(bin, 'systemd-run'), '#!/bin/sh\nexit 0\n', {
    mode: 0o700,
  });
  await writeFile(join(bin, 'systemctl'), '#!/bin/sh\nexit 1\n', {
    mode: 0o700,
  });
  const runtime = createRuntime(
    harness.ctx,
    {
      env: { PATH: bin },
      sampleCapacityHost: async () => ({
        memory: host,
        psi: 0,
        cpus: 4,
        load: 0,
      }),
    },
    { /** No external lease to release. */ release() {} }
  );
  const snapshot = await updatePool(runtime, 8);
  assert.equal(snapshot.enforcedMax, null);
  assert.match(snapshot.enforcementHint ?? '', /Detached jobs/);
});
