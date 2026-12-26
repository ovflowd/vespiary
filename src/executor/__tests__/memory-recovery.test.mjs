/** @import { PoolReason } from '../pool/reasons.mjs' */

import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { it } from 'node:test';

import { createExecutorHarness } from '#test/executor.mjs';
import { createProject } from '#test/services.mjs';

import { newTrackedJob } from '../job-files.mjs';
import { weighMemory } from '../pool/index.mjs';
import { jobLimit } from '../pool/observe.mjs';
import { releaseMemoryPause, relievePressure } from '../pool/pressure.mjs';
import { createRuntime } from '../runtime.mjs';
import { freshState, loadState } from '../state.mjs';

/** @import { PoolSnapshot } from '../pool/index.mjs' */
/** @import { ExecJob } from '../types.d.ts' */

const gib = 2 ** 30;
const TICK = 2000;
const THRESHOLD = 5;
/** The satellites this was measured on: no swap, most memory free. */
const NODE = { total: 16.8 * gib, max: 12.6 * gib, reserve: 1.68 * gib };

/**
 * @typedef {object} SimJob
 * @property {string} id
 * @property {number} estimate
 * @property {number} demand - Anonymous memory it needs to make progress
 * @property {number} anon - What it got so far
 * @property {number} cache
 * @property {number} high
 * @property {number} [wantCache] - File cache it fills up again when it can
 * @property {boolean} [throttled]
 * @property {boolean} [frozen]
 */

/**
 * @param {SimJob} job
 * @returns {boolean}
 */
const stalled = job => !job.frozen && job.demand > job.anon;

/**
 * A node without swap. A job over its soft limit keeps its anonymous memory but
 * gets no more, and that stall is what PSI reports.
 * @param {SimJob[]} jobs - Running jobs, changed in place
 * @param {{other?:number,psi?:number,rate?:number}} [start] - Memory used
 * outside the pool, and how much a job allocates per tick
 * @returns {{ jobs: SimJob[]; other: number; psi: number; now: number; } & { stalled: () => string[]; available: () => number; step(): void; }}
 */
const simulate = (jobs, { other = gib, psi = 0, rate = gib } = {}) => {
  const node = { jobs, other, psi, now: 1_000_000 };
  const available = () =>
    NODE.total - node.other - jobs.reduce((sum, job) => sum + job.anon, 0);
  return Object.assign(node, {
    stalled: () => jobs.filter(stalled).map(job => job.id),
    available,
    step() {
      node.now += TICK;
      for (const job of jobs.filter(item => !item.frozen)) {
        const next = Math.min(job.demand, job.anon + rate);
        job.anon = Math.max(job.anon, Math.min(next, job.high));
        job.cache = Math.min(
          Math.max(job.cache, job.wantCache ?? 0),
          Math.max(0, job.high - job.anon)
        );
      }
      const stall = jobs.some(stalled) || available() < NODE.reserve ? 99.6 : 0;
      node.psi = stall + (node.psi - stall) * Math.exp(-TICK / 10_000);
    },
  });
};

/** @typedef {ReturnType<typeof simulate>} SimNode */

/**
 * The policy this replaced: any PSI is pressure, limits drop to 75% of usage and
 * only come back after 20 seconds without it.
 * @returns {(node: SimNode) => boolean}
 */
const legacyPolicy = () => {
  /** @type {number|undefined} */
  let healthy;
  /** @type {number|undefined} */
  let pressed;
  /**
   * @param {SimNode} node
   * @returns {boolean}
   */
  return node => {
    const { jobs, now } = node;
    const pressure = node.psi >= THRESHOLD || node.available() < NODE.reserve;
    if (!pressure) {
      pressed = undefined;
      healthy ??= now;
      const throttled = jobs.find(job => job.throttled);
      if (now - healthy >= 20_000 && throttled) {
        throttled.high = throttled.estimate;
        throttled.throttled = false;
      }
      return pressure;
    }
    healthy = undefined;
    pressed ??= now;
    const largest = jobs
      .filter(job => !job.throttled && !job.frozen)
      .toSorted((a, b) => b.anon - a.anon)[0];
    if (largest) {
      largest.high =
        Math.min(largest.estimate, largest.anon + largest.cache) * 0.75;
      largest.throttled = true;
    } else if (
      now - pressed >= 15_000 &&
      jobs.length > 1 &&
      !jobs.some(job => job.frozen)
    ) {
      /** @type {SimJob} */ (jobs[0]).frozen = true;
    }
    return pressure;
  };
};

/**
 * Run the real policy on the simulated node, through a systemctl that logs.
 * @param {Awaited<ReturnType<typeof createExecutorHarness>>} harness
 * @param {SimNode} node
 * @returns {Promise<(() => Promise<{ hostFree: number; hostTotal: number; psi: number | null; poolPsi: number | null; jobs: { id: string; projectId: string; title: string; provider: string; model: string | null; effort: 'low' | 'medium' | 'high' | 'xhigh' | 'max' | null | undefined; accountId: string | null; leaseNode: string | null; startedAt: number | null; peak: number; ramping: boolean; progress: number | null; priority: number; paused: boolean; growth: number; held: boolean; stalled: boolean; softLimit: number | null; unreclaimable: number | null; current: number | null; estimate: number; ceiling: number; }[]; slots: { memory: number; cpu: number; limit: number; }; ramping: boolean; pressure: boolean; ceiling: number; auto: boolean; at: number; nextEstimate: number | null; reason: PoolReason | null; left: number; growthRoom: number; used: number; reserved: number; poolFree: number; free: number; max: number; requested: number; enforcedMax: number | null; enforcementHint: string | null; reserve: number; }>) & { stop: (id: string) => boolean; }>}
 */
const currentPolicy = async (harness, node) => {
  const bin = join(harness.paths.home, 'bin');
  const log = join(bin, 'memory-controls');
  await writeFile(
    join(bin, 'systemctl'),
    `#!/bin/sh\nprintf '%s\\n' "$*" >> "${log}"\n`,
    { mode: 0o700 }
  );
  await writeFile(log, '');
  const runtime = createRuntime(
    harness.ctx,
    { env: { PATH: bin } },
    { /** No external lease to release. */ release() {} }
  );
  for (const { id, estimate, throttled, frozen } of node.jobs) {
    const job = /** @type {ExecJob} */ (
      /** @type {unknown} */ ({ id, memoryEstimate: estimate, priority: 1 })
    );
    const item = newTrackedJob(harness.clock, job, freshState(job));
    Object.assign(item.state, {
      launcher: 'systemd',
      launchedAt: 0,
      ...(throttled && { memoryThrottled: true }),
      ...(frozen && { memoryPausedAt: node.now }),
    });
    runtime.tracked.set(id, item);
  }
  let applied = 0;
  /** Apply what the policy asked systemd for. */
  const control = async () => {
    const lines = await readFile(log, 'utf8');
    const commands = lines.trim().split('\n').filter(Boolean);
    for (const command of commands.slice(applied)) {
      const job = node.jobs.find(({ id }) =>
        command.includes(`vespiary-job-${id}-`)
      );
      assert.ok(job, command);
      const high = /MemoryHigh=(\d+)$/.exec(command)?.[1];
      if (high) {
        job.high = Number(high);
      } else {
        job.frozen = command.includes(' freeze ');
      }
    }
    applied = commands.length;
  };
  const policy = async () => {
    const context = { now: node.now, threshold: THRESHOLD, ceiling: 6 * gib };
    const observed = node.jobs.map(job => {
      const item = runtime.tracked.get(job.id);
      assert.ok(item);
      const current = job.anon + job.cache;
      const psi = node.stalled().includes(job.id) ? node.psi : 0;
      return {
        ...jobLimit(
          item,
          { current, estimate: job.estimate, ceiling: context.ceiling },
          {
            softLimit: job.high,
            unreclaimable: job.anon,
            cache: job.cache,
            psi,
          },
          context
        ),
        id: job.id,
        anonymous: job.anon,
        priority: 1,
        progress: 1,
        ramping: false,
      };
    });
    const { state, headroom } = weighMemory(
      runtime,
      {
        memory: { total: NODE.total, available: node.available() },
        psi: node.psi,
        cpus: 4,
        load: 0,
      },
      {
        max: NODE.max,
        reserve: NODE.reserve,
        sliceUsage: null,
        psi: node.psi,
        ...context,
      },
      /** @type {Parameters<typeof weighMemory>[3]} */ (
        /** @type {unknown} */ (observed)
      )
    );
    const snapshot = /** @type {PoolSnapshot} */ (
      /** @type {unknown} */ ({
        jobs: observed,
        at: node.now,
        pressure: state === 'pressure',
        reason: null,
        ...headroom,
      })
    );
    await relievePressure(runtime, snapshot);
    await control();
    return snapshot;
  };
  return Object.assign(policy, {
    /**
     * @param {string} id
     * @returns {boolean}
     */
    stop: id => runtime.tracked.delete(id),
  });
};

/**
 * One job on an empty node, growing to three times its estimate.
 * @returns {{ id: string; estimate: number; demand: number; anon: number; cache: number; high: number; }[]}
 */
const growingJob = () => [
  {
    id: 'grows',
    estimate: 1.5 * gib,
    demand: 4.5 * gib,
    anon: gib,
    cache: gib / 10,
    high: 1.5 * gib,
  },
];

/**
 * Jobs the old policy left throttled below what they hold, one frozen.
 * @returns {{ id: string; estimate: number; demand: number; anon: number; cache: number; high: number; throttled: boolean; frozen: boolean; }[]}
 */
const stuckJobs = () =>
  [0.6, 0.7, 0.9].map((size, index) => ({
    id: `stuck-${index}`,
    estimate: gib,
    demand: 2 * gib,
    anon: size * gib,
    cache: 0,
    high: size * gib * 0.75,
    throttled: true,
    frozen: index === 0,
  }));

for (const [name, jobs, psi] of /** @type {const} */ ([
  ['a job outgrows its estimate', growingJob, 0],
  ['jobs are already stuck', stuckJobs, 99.6],
])) {
  it(`recovers when ${name}, where the old policy locked up`, async () => {
    const before = simulate(jobs(), { psi });
    const legacy = legacyPolicy();
    for (let tick = 0; tick < 1800; tick++) {
      before.step();
      legacy(before);
    }
    assert.ok(before.available() > 10 * gib, 'the node had memory all along');
    assert.ok(before.stalled().length > 0, 'still stalled after an hour');
    assert.ok(before.psi > 99);

    await using harness = await createExecutorHarness();
    const node = simulate(jobs(), { psi });
    const policy = await currentPolicy(harness, node);
    for (let tick = 0; tick < 45; tick++) {
      node.step();
      const snapshot = await policy();
      assert.equal(snapshot.pressure, false);
    }
    assert.deepEqual(node.stalled(), []);
    assert.ok(node.jobs.every(job => !job.frozen && job.anon === job.demand));
    assert.ok(node.psi < THRESHOLD);
  });
}

it('releases a job held by its limit on a nearly full host', async () => {
  await using harness = await createExecutorHarness();
  // About 1.5 GiB above the reserve once it has what it needs.
  const node = simulate(
    [{ ...growingJob()[0], demand: 3 * gib, high: 1.2 * gib }].map(job => ({
      ...job,
      id: 'held',
    })),
    { other: 10.6 * gib, psi: 99.6 }
  );
  const policy = await currentPolicy(harness, node);
  for (let tick = 0; tick < 60; tick++) {
    node.step();
    const snapshot = await policy();
    assert.equal(snapshot.pressure, false);
    assert.ok(node.available() >= NODE.reserve);
  }
  assert.deepEqual(node.stalled(), []);
});

it('still throttles, freezes and recovers around a real shortage', async () => {
  await using harness = await createExecutorHarness();
  const node = simulate([
    {
      id: 'a-cached',
      estimate: 4 * gib,
      demand: gib,
      anon: gib,
      cache: 3 * gib,
      high: 4 * gib,
    },
    {
      id: 'b-pinned',
      estimate: 3 * gib,
      demand: 3 * gib,
      anon: 3 * gib,
      cache: 0,
      high: 3 * gib,
    },
  ]);
  const policy = await currentPolicy(harness, node);
  const [cached, pinned] = node.jobs;
  assert.ok(cached && pinned);
  node.step();
  await policy();
  assert.equal(cached.high, 4 * gib);

  pinned.high = 6 * gib;
  const before = pinned.high;
  node.other = 12 * gib;
  node.step();
  const first = await policy();
  assert.equal(first.pressure, true);
  assert.ok(cached.high <= 3 * gib, 'throttled on the first reading');
  assert.ok(pinned.high >= pinned.anon, 'keeps what it cannot give back');
  assert.ok(pinned.high < before, 'but gets no more');
  for (let tick = 0; tick < 8; tick++) {
    node.step();
    await policy();
  }
  assert.equal(node.jobs.filter(job => job.frozen).length, 1);

  node.other = gib;
  for (let tick = 0; tick < 25; tick++) {
    node.step();
    await policy();
  }
  assert.equal(
    node.jobs.some(job => job.frozen),
    false
  );
  assert.ok(cached.high >= cached.estimate);
});

/**
 * Two jobs of 5 GiB that both got as far as the host reserve allows.
 * @returns {SimJob[]} The jobs
 */
const lockedJobs = () =>
  ['a', 'b'].map(id => ({
    id,
    estimate: 1.5 * gib,
    demand: 5 * gib,
    anon: 1.5 * gib,
    cache: 0,
    high: 1.5 * gib,
  }));

for (const [name, noise] of /** @type {const} */ ([
  ['steady', 0],
  ['noisy', 40 * 2 ** 20],
])) {
  it(`frees memory for one of two jobs that hold each other up on a ${name} host`, async () => {
    await using harness = await createExecutorHarness();
    const other = 8 * gib;
    const node = simulate(lockedJobs(), { other });
    const policy = await currentPolicy(harness, node);
    let pausedFor = 0;
    let stopped = 0;
    for (let tick = 0; tick < 150; tick++) {
      node.other = other + noise * Math.sin(tick);
      node.step();
      await policy();
      const frozen = node.jobs.findIndex(job => job.frozen);
      pausedFor = frozen === -1 ? 0 : pausedFor + TICK;
      // The monitor stops a job after a minute of pause.
      if (pausedFor > 60_000) {
        policy.stop(node.jobs.splice(frozen, 1)[0]?.id ?? '');
        pausedFor = 0;
        stopped++;
      }
    }
    assert.equal(stopped, 1);
    assert.equal(node.jobs[0]?.anon, 5 * gib);
    assert.deepEqual(node.stalled(), []);
  });
}

it('waits for a running job instead of pausing the only stalled one', async () => {
  await using harness = await createExecutorHarness();
  const [first, second] = lockedJobs();
  assert.ok(first && second);
  const node = simulate(
    [{ ...first, demand: 4 * gib, anon: 4 * gib, high: 6 * gib }, second],
    { other: 8 * gib }
  );
  const policy = await currentPolicy(harness, node);
  for (let tick = 0; tick < 150; tick++) {
    node.step();
    await policy();
    assert.equal(
      node.jobs.some(job => job.frozen),
      false
    );
  }
  assert.deepEqual(node.stalled(), ['b']);
  policy.stop('a');
  node.jobs.splice(0, 1);
  for (let tick = 0; tick < 30; tick++) {
    node.step();
    await policy();
  }
  assert.deepEqual(node.stalled(), []);
});

it('does not pause jobs that fit once their cache is dropped', async () => {
  await using harness = await createExecutorHarness();
  const node = simulate(
    ['a', 'b', 'c'].map(id => ({
      id,
      estimate: 1.5 * gib,
      demand: 4 * gib,
      anon: gib,
      cache: 0,
      wantCache: 1.5 * gib,
      high: 1.5 * gib,
    })),
    { other: 1.5 * gib, rate: gib / 20 }
  );
  const policy = await currentPolicy(harness, node);
  for (let tick = 0; tick < 200; tick++) {
    node.step();
    const snapshot = await policy();
    assert.equal(snapshot.pressure, false);
    assert.equal(
      node.jobs.some(job => job.frozen),
      false
    );
    const promised = node.jobs.reduce((sum, job) => sum + job.high, 0);
    assert.ok(promised <= NODE.max, `limits add up to ${promised}`);
  }
  assert.ok(node.jobs.every(job => job.anon === 4 * gib));
});

it('takes back unused room before another program exhausts the host', async () => {
  await using harness = await createExecutorHarness();
  const node = simulate(
    [
      { id: 'a', anon: 4.35 * gib, high: 5.06 * gib },
      { id: 'b', anon: 4.6 * gib, high: 5.44 * gib },
    ].map(job => ({
      ...job,
      estimate: 1.5 * gib,
      demand: 6 * gib,
      cache: 0,
    })),
    { other: 7 * gib, rate: gib / 8 }
  );
  const policy = await currentPolicy(harness, node);
  const first = await policy();
  assert.equal(first.pressure, true);
  assert.ok(
    node.jobs.every(job => job.high < job.anon + gib / 4),
    'every job is capped on the first reading'
  );
  for (let tick = 0; tick < 30; tick++) {
    node.step();
    await policy();
    assert.ok(node.available() > 0.4 * gib);
  }
  assert.equal(node.jobs.filter(job => job.frozen).length, 1);
});

it('leases through finished-job cache while preserving running usage', async () => {
  await using harness = await createExecutorHarness();
  const project = await createProject(harness.services);
  const runtime = createRuntime(
    harness.ctx,
    { env: {} },
    { /** No external lease to release. */ release() {} }
  );
  for (const { current, cache, used, psi } of [
    { current: 0, cache: 0, used: 1, psi: 0 },
    { current: 0, cache: 0, used: 1, psi: 99.6 },
    { current: 2, cache: 2, used: 3, psi: 0 },
    { current: 4, cache: 1, used: 4, psi: 0 },
  ]) {
    const jobs = current
      ? [
          {
            current: current * gib,
            anonymous: (current - cache) * gib,
            cache: cache * gib,
            growing: false,
            held: false,
            estimate: gib,
            ceiling: 6 * gib,
          },
        ]
      : [];
    const { state, headroom } = weighMemory(
      runtime,
      {
        memory: { total: 16 * gib, available: 14 * gib },
        psi,
        cpus: 4,
        load: 0,
      },
      {
        max: 12 * gib,
        reserve: 2 * gib,
        sliceUsage: 12 * gib,
        sliceCache: 11 * gib,
        psi,
        now: 1,
        threshold: THRESHOLD,
        ceiling: 6 * gib,
      },
      /** @type {Parameters<typeof weighMemory>[3]} */ (jobs)
    );
    assert.equal(state, 'ok');
    assert.equal(headroom.used, used * gib);
    assert.equal(headroom.poolFree, (12 - used) * gib);
    assert.equal(headroom.free, headroom.poolFree);
    if (!current) {
      assert.ok(headroom.growthRoom > 10.5 * gib);
    }
    const title = `Cache ${current} ${psi}`;
    await harness.services.queue.enqueue(
      { title, project: project.id, prompt: title },
      { by: 'test' }
    );
    const job = await harness.services.queue.lease({
      nodeId: 'n1',
      memory: { free: headroom.free, ceiling: 6 * gib, auto: false },
    });
    assert.equal(job?.title, title);
    assert.ok((job?.memoryEstimate ?? 0) > 0);
  }
});

for (const code of [0, 1]) {
  it(`${code ? 'restarts the pause of' : 'thaws'} a job found frozen after a restart when systemd ${code ? 'fails' : 'answers'}`, async () => {
    await using harness = await createExecutorHarness();
    const bin = join(harness.paths.home, 'bin');
    await writeFile(join(bin, 'systemctl'), `#!/bin/sh\nexit ${code}\n`, {
      mode: 0o700,
    });
    const runtime = createRuntime(
      harness.ctx,
      { env: { PATH: bin } },
      { /** No external lease to release. */ release() {} }
    );
    const job = /** @type {ExecJob} */ (
      /** @type {unknown} */ ({ id: 'frozen' })
    );
    const item = newTrackedJob(harness.clock, job, freshState(job));
    Object.assign(item.state, { launcher: 'systemd', memoryPausedAt: 1 });
    await releaseMemoryPause(runtime, item);
    const saved = await loadState(harness.paths, job.id);
    assert.equal(saved?.memoryPausedAt, code ? harness.clock.now() : undefined);
  });
}
