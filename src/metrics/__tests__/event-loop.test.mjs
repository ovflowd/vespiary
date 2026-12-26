import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { createTestServices } from '#test/services.mjs';

import {
  LOOP_ALERT_EVERY_MS,
  LOOP_CHECK_MS,
  LOOP_FINE,
  LOOP_SETTLE_MS,
  LOOP_SLOW,
  SAMPLE_MS,
} from '../constants.mjs';
import {
  createEventLoopMonitor,
  loopDelayCause,
  lowClass,
  readCpuPriority,
} from '../event-loop.mjs';
import { checkEventLoop } from '../sampling.mjs';

/** @import { ModuleContext } from '#src/types.d.ts' */
/**
 * @import {
 * CpuPriority,
 * EventLoopDelay,
 * EventLoopMonitor,
 * } from '../types.d.ts'
 */

const NORMAL = { nice: 0, policy: null, weight: 100 };
const SAMPLES = LOOP_SETTLE_MS / SAMPLE_MS;

/**
 * A monitor on a clock the test moves, already checking.
 *
 * @param {CpuPriority} [rank] - The CPU priority
 * @returns {{monitor: EventLoopMonitor, sample: (late: number, wait?: number)
 * => Promise<EventLoopDelay | null>, run: (count: number, stall?: number) =>
 * Promise<EventLoopDelay | null>}}
 */
const manual = (rank = NORMAL) => {
  let time = 0;
  let waited = 0;
  const monitor = createEventLoopMonitor({
    now: () => time,
    cpuWait: async () => waited,
    priority: async () => rank,
  });
  monitor.start();
  monitor.stop();

  return {
    monitor,
    /**
     * One sample of ten checks, each late by some milliseconds.
     *
     * @param {number} late - How late every check is
     * @param {number} [wait] - How much of that is waiting for a CPU
     * @returns {ReturnType<typeof monitor.sample>} The sample
     */
    sample: (late, wait = 0) => {
      for (let i = 0; i < 10; i++) {
        time += LOOP_CHECK_MS + late;
        waited += wait;
        monitor.check();
      }

      return monitor.sample();
    },
    /**
     * Samples as long as the daemon takes them, each with at most one stall.
     *
     * @param {number} count - How many samples
     * @param {number} [stall] - How long it waits for a CPU in each, in ms
     * @returns {Promise<EventLoopDelay | null>}
     */
    run: async (count, stall = 0) => {
      let last = null;
      for (let i = 0; i < count; i++) {
        const end = time + SAMPLE_MS;
        time += LOOP_CHECK_MS + stall;
        waited += stall;
        monitor.check();
        while (time < end) {
          time += LOOP_CHECK_MS;
          monitor.check();
        }
        last = await monitor.sample();
      }

      return last;
    },
  };
};

/**
 * @param {Awaited<ReturnType<typeof createTestServices>>} t - The services
 * @returns {ModuleContext}
 */
const contextOf = t =>
  /** @type {ModuleContext} */ (
    /** @type {unknown} */ ({
      nodeId: 'one',
      clock: t.clock,
      services: t.services,
      config: { cluster: { nodeName: 'one' } },
    })
  );

/**
 * @param {number} policy - The policy of proc(5)
 * @returns {string}
 */
const statWith = policy => {
  const fields = Array.from({ length: 50 }, (_, i) => String(i + 3));
  fields[41 - 3] = String(policy);

  return `42 (node (x) y) ${fields.join(' ')}`;
};

/** A reading that says neither way. */
const reading = { p50: 1, p99: 300, max: 1500, cpuWaitPct: 40 };
const slow = {
  ...reading,
  cause: 'Its CPU priority is low (nice 10).',
  steady: false,
};
const steady = { ...reading, cause: null, steady: true };

describe('event loop delay', () => {
  it('reports how late checks ran since the last sample', async () => {
    const { monitor, sample } = manual();
    const fine = await sample(0);
    const late = await sample(40, 30);
    const nothing = await monitor.sample();

    assert.deepEqual([fine?.p99, fine?.max], [0, 0]);
    assert.equal(fine?.cpuWaitPct, null, 'one reading has no rate');
    assert.deepEqual([late?.p50, late?.max, late?.cpuWaitPct], [40, 40, 21]);
    assert.equal(nothing, null);
  });

  it('names a low CPU priority once delays last, until they have been fine as long', async () => {
    const { run } = manual({ nice: 10, policy: 'idle', weight: 20 });

    const early = await run(SAMPLES, 1800);
    assert.equal(early?.cause, null);
    const late = await run(1, 1800);
    assert.match(
      String(late?.cause),
      /priority is low \(idle scheduling class, nice 10, CPU weight 20\)/
    );

    const recovering = await run(SAMPLES - 1);
    assert.ok(recovering?.cause);
    assert.equal(recovering.steady, false);
    const over = await run(1);
    assert.deepEqual([over?.cause, over?.steady], [null, true]);
  });

  it('notices one long stall a minute, but not a few', async () => {
    const { run } = manual();
    const perMinute = 60_000 / SAMPLE_MS;
    /**
     * Runs a minute that starts with a stall.
     *
     * @returns {Promise<(string | null | undefined)[]>}
     */
    const minute = async () => {
      const stalled = await run(1, 1800);
      const rest = await run(perMinute - 1);

      return [stalled?.cause, rest?.cause];
    };

    for (let i = 0; i < 5; i++) {
      const causes = await minute();
      assert.deepEqual(causes, [null, null]);
    }

    const [stalled, rest] = await minute();
    assert.ok(stalled);
    assert.equal(rest, stalled, 'the time between two stalls ends nothing');
  });

  it('starts over after a quiet while', async () => {
    const { run } = manual();

    await run(SAMPLES - 1, 1800);
    await run(SAMPLES / 2);
    const again = await run(SAMPLES, 1800);

    assert.equal(again?.cause, null);
  });

  it('ends only well below the limit that starts it', async () => {
    const { run } = manual();

    await run(SAMPLES + 1, LOOP_SLOW.max);
    const between = await run(2 * SAMPLES, LOOP_FINE.max);
    assert.ok(between?.cause);
    const over = await run(SAMPLES, LOOP_FINE.max - 50);
    assert.equal(over?.cause, null);
  });

  it('tells a busy host and its own work apart', () => {
    assert.match(loopDelayCause(60, NORMAL), /short of CPU.*60%/);
    assert.match(
      loopDelayCause(1, { nice: 10, policy: null, weight: 20 }),
      /own work/
    );
    assert.match(
      loopDelayCause(null, { nice: 5, policy: null, weight: null }),
      /nice 5.* Lower Nice=, raise CPUWeight=/
    );
    assert.match(loopDelayCause(null, NORMAL), /may be short/);
  });

  it('tells a low scheduling class', () => {
    assert.equal(lowClass(statWith(5)), 'idle');
    assert.equal(lowClass(statWith(3)), 'batch');
    assert.equal(lowClass(statWith(0)), null);
    assert.equal(lowClass(null), null);
  });

  it('reads this process on any platform', async () => {
    const priority = await readCpuPriority();

    assert.equal(typeof priority.nice, 'number');
    assert.ok(priority.weight === null || priority.weight > 0);
  });

  it('alerts once, and once more when it is over', async () => {
    await using t = await createTestServices();
    const ctx = contextOf(t);

    for (const next of [
      steady,
      slow,
      slow,
      { ...steady, steady: false },
      steady,
      steady,
    ]) {
      await checkEventLoop(ctx, next);
    }

    await t.services.eventsLog.sweepAlerts();
    const events = await t.services.eventsLog.recent({ types: ['alert'] });

    assert.deepEqual(
      events.map(event => [event.data.kind, Boolean(event.data.resolved)]),
      [
        ['daemon.normal', false],
        ['daemon.slow', true],
      ]
    );
    assert.match(JSON.stringify(events[1]?.data), /CPU priority is low/);
  });

  it('alerts again only hours later when it comes and goes', async () => {
    await using t = await createTestServices();
    const ctx = contextOf(t);
    /** @returns {unknown[]} The kinds of the alerts so far, oldest first */
    const kinds = () => t.eventsOf('alert').map(event => event.data.kind);

    for (const next of [slow, steady, slow, steady, slow]) {
      await checkEventLoop(ctx, next);
    }
    assert.deepEqual(kinds(), ['daemon.slow', 'daemon.normal']);

    t.clock.advance(LOOP_ALERT_EVERY_MS - 1);
    await checkEventLoop(ctx, slow);
    assert.equal(kinds().length, 2);
    t.clock.advance(1);
    await checkEventLoop(ctx, slow);
    await checkEventLoop(ctx, slow);
    assert.deepEqual(kinds(), ['daemon.slow', 'daemon.normal', 'daemon.slow']);
  });
});
