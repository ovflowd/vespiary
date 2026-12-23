import { readFile } from 'node:fs/promises';
import { getPriority } from 'node:os';
import { dirname, join } from 'node:path';

import {
  CGROUP_ROOT,
  CPU_WAIT_PCT,
  DEFAULT_CPU_WEIGHT,
  LOOP_CHECK_MS,
  LOOP_FINE,
  LOOP_SETTLE_MS,
  LOOP_SLOW,
  LOOP_SPELL_GAP_MS,
} from './constants.mjs';

/** @import { Services } from '#services/types.d.ts' */
/**
 * @import {
 *   CpuPriority,
 *   EventLoopDelay,
 *   EventLoopMonitor,
 *   LoopDelay,
 * } from './types.d.ts'
 */

/** Scheduling policies of proc(5) that yield to every normal process. */
const LOW_CLASSES = new Map([
  [3, 'batch'],
  [5, 'idle'],
]);

/**
 * The last reading of each daemon, for its status.
 *
 * @type {WeakMap<Services, LoopDelay>}
 */
export const loopDelays = new WeakMap();

/**
 * A file's text, or null where the kernel does not have it.
 *
 * @param {string} path - The file
 * @returns {Promise<string | null>} Its text
 */
const readOrNull = async path => {
  try {
    const text = await readFile(path, 'utf8');

    return text;
  } catch {
    return null;
  }
};

/**
 * How long the daemon's main thread has waited for a CPU while it had work.
 *
 * @returns {Promise<number | null>} Milliseconds since it started, or null
 * where the kernel does not count it
 */
const readCpuWait = async () => {
  const text = await readOrNull('/proc/self/schedstat');
  const [ran, waited] = (text ?? '').trim().split(' ').map(Number);

  return ran && waited !== undefined ? waited / 1e6 : null;
};

/**
 * The scheduling class of a process, when that is a low one.
 *
 * @param {string | null} stat - `/proc/self/stat`, null off Linux
 * @returns {string | null} Its name
 */
export const lowClass = stat => {
  // The command name may contain spaces and parentheses. The first field after
  // it is field 3 of proc(5), and the policy is field 41.
  const fields = stat?.slice(stat.lastIndexOf(')') + 2).split(' ') ?? [];

  return LOW_CLASSES.get(Number(fields[38])) ?? null;
};

/**
 * How the daemon ranks when CPUs are short: its nice value, its scheduling
 * class, and the lowest CPU weight among the control groups it runs in.
 *
 * @returns {Promise<CpuPriority>} The priority
 */
export const readCpuPriority = async () => {
  const stat = await readOrNull('/proc/self/stat');
  const groups = await readOrNull('/proc/self/cgroup');
  let path = /^0::(\/.*)$/m.exec(groups ?? '')?.[1] ?? '/';
  let weight = null;

  while (path !== '/') {
    const text = await readOrNull(join(CGROUP_ROOT, path, 'cpu.weight'));
    const own = Number.parseInt(text ?? '', 10);

    if (Number.isFinite(own)) {
      weight = Math.min(weight ?? own, own);
    }

    path = dirname(path);
  }

  return { nice: getPriority(), policy: lowClass(stat), weight };
};

/**
 * Why timers and requests wait, in a sentence: the daemon ranks below others
 * for the CPU, the host has none to spare, or its own work holds the loop. A
 * synchronous command counts as its own work, although it may lack a CPU.
 *
 * @param {number | null} cpuWaitPct - Share of the time it waited for a CPU
 * @param {CpuPriority} priority - How it ranks for one
 * @returns {string} The cause
 */
export const loopDelayCause = (cpuWaitPct, { nice, policy, weight }) => {
  const low = [
    policy && `${policy} scheduling class`,
    nice > 0 && `nice ${nice}`,
    weight !== null && weight < DEFAULT_CPU_WEIGHT && `CPU weight ${weight}`,
  ].filter(Boolean);

  if (cpuWaitPct !== null && cpuWaitPct < CPU_WAIT_PCT) {
    return 'It hardly waited for a CPU, so its own work or a command it waits for holds it up.';
  }

  const waited =
    cpuWaitPct === null
      ? ''
      : ` It waited for a CPU ${Math.round(cpuWaitPct)}% of the time.`;

  if (low.length > 0) {
    return `Its CPU priority is low (${low.join(', ')}), so other processes run first.${waited} Lower Nice=, raise CPUWeight= or set CPUSchedulingPolicy=other for its service.`;
  }

  return cpuWaitPct === null
    ? 'The host may be short of CPU.'
    : `The host is short of CPU.${waited} Run fewer jobs at once.`;
};

/**
 * The value at or below which a share of the sorted values lie. Rounds down,
 * so one stall among a hundred checks shows in the maximum and not here.
 *
 * @param {number[]} sorted - The values, ascending
 * @param {number} share - Such as 0.99
 * @returns {number} The value, 0 for none
 */
const quantile = (sorted, share) =>
  sorted[Math.max(0, Math.floor(sorted.length * share) - 1)] ?? 0;

/**
 * Reads the share of the time since the last reading that the main thread
 * waited for a CPU.
 *
 * @param {() => number} now - A monotonic clock
 * @param {() => Promise<number | null>} cpuWait - The total waited so far
 * @returns {() => Promise<number | null>} Percent, or null when unknown, as
 * on the first reading
 */
const createWaitShare = (now, cpuWait) => {
  /** @type {{ at: number, waited: number } | null} */
  let last = null;

  return async () => {
    const waited = await cpuWait();
    const previous = last;

    if (waited === null) {
      return null;
    }

    last = { at: now(), waited };

    return previous === null || last.at <= previous.at
      ? null
      : Math.min(
          100,
          ((waited - previous.waited) / (last.at - previous.at)) * 100
        );
  };
};

/**
 * Tells a lasting problem from a single stall. The spell of slow samples has
 * to last before it counts, and fine ones have to last before it is over.
 *
 * @param {() => number} now - A monotonic clock
 * @returns {(delay: Pick<LoopDelay, 'p99' | 'max'>) => 'slow' | 'fine' | null}
 * Notes a sample and says what has lasted, or null while neither has
 */
const createSpells = now => {
  /** @type {{ from: number, to: number } | null} */
  let slow = null;
  let fineFrom = now();

  return ({ p99, max }) => {
    const at = now();

    if (p99 >= LOOP_SLOW.p99 || max >= LOOP_SLOW.max) {
      const from = slow && at - slow.to <= LOOP_SPELL_GAP_MS ? slow.from : at;

      slow = { from, to: at };
    }

    if (p99 >= LOOP_FINE.p99 || max >= LOOP_FINE.max) {
      fineFrom = at;
    }

    if (at - fineFrom >= LOOP_SETTLE_MS) {
      return 'fine';
    }

    return slow?.to === at && at - slow.from >= LOOP_SETTLE_MS ? 'slow' : null;
  };
};

/**
 * Measures how late the daemon's timers fire, which is how long a request
 * can wait before anyone looks at it.
 *
 * @param {{ now?: () => number, cpuWait?: () => Promise<number | null>, priority?: () => Promise<CpuPriority> }} [options]
 * - A monotonic clock and what reads the kernel, for tests
 * @returns {EventLoopMonitor} The monitor, not started yet
 */
export const createEventLoopMonitor = ({
  now = () => performance.now(),
  cpuWait = readCpuWait,
  priority = readCpuPriority,
} = {}) => {
  /** @type {NodeJS.Timeout | null} */
  let timer = null;
  /** @type {number[]} */
  let delays = [];
  let expected = 0;
  const waitShare = createWaitShare(now, cpuWait);
  const lasting = createSpells(now);
  /** @type {string | null} */
  let cause = null;

  /** Notes how late this check is. */
  const check = () => {
    const at = now();

    delays.push(Math.max(0, at - expected));
    expected = at + LOOP_CHECK_MS;
  };

  return {
    check,

    /** Starts checking. */
    start() {
      expected = now() + LOOP_CHECK_MS;
      timer ??= setInterval(check, LOOP_CHECK_MS);
      timer.unref();
    },

    /** Stops checking. */
    stop() {
      clearInterval(timer ?? undefined);
      timer = null;
    },

    /**
     * The delays since the last sample, and why they are high from when they
     * have stayed so for minutes until they have been fine as long.
     *
     * @returns {Promise<EventLoopDelay | null>} The delays, or null when
     * nothing was checked
     */
    async sample() {
      // The first sample comes right after the start.
      if (timer && delays.length === 0) {
        check();
      }

      const sorted = delays.toSorted((a, b) => a - b);

      delays = [];

      if (sorted.length === 0) {
        return null;
      }

      const p99 = quantile(sorted, 0.99);
      const max = quantile(sorted, 1);
      const cpuWaitPct = await waitShare();
      const state = lasting({ p99, max });

      if (state === 'slow') {
        const rank = await priority();

        cause = loopDelayCause(cpuWaitPct, rank);
      } else if (state === 'fine') {
        cause = null;
      }

      return {
        p50: Math.round(quantile(sorted, 0.5)),
        p99: Math.round(p99),
        max: Math.round(max),
        cpuWaitPct: cpuWaitPct === null ? null : Math.round(cpuWaitPct),
        cause,
        steady: state === 'fine',
      };
    },
  };
};
