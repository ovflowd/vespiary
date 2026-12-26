import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { memoryCounter, memoryPressure } from './pool/cgroup.mjs';

const ROOT = '/sys/fs/cgroup';

/** Kernel memory that reclaim cannot free while the job runs. */
const PINNED = [
  'kernel_stack',
  'pagetables',
  'percpu',
  'sock',
  'slab_unreclaimable',
];

/**
 * Read `memory.stat`. A missing file has no counters.
 * @param {string} dir - Controller directory
 * @returns {Promise<Map<string, number>>}
 * Parsed byte counters keyed by kernel counter name.
 */
const readStat = async dir => {
  const stat = await readFile(join(dir, 'memory.stat'), 'utf8').catch(() => '');
  return new Map(
    stat.split('\n').map(line => {
      const [name, value] = line.split(' ');
      return [name, Number(value)];
    })
  );
};

/**
 * Add up counters, taking a missing one as zero.
 * @param {Awaited<ReturnType<typeof readStat>>} values - Parsed `memory.stat`
 * @param {string[]} names - Counters to add up
 * @returns {number} A total in the counter's native units.
 */
const sum = (values, names) =>
  names.reduce((total, name) => total + (values.get(name) ?? 0), 0);

/**
 * File cache charged to a cgroup and everything below it.
 * @param {string} dir - Controller directory
 * @returns {Promise<number>}
 * Bytes the cgroup charges for active and inactive file pages.
 */
export const fileCache = async dir => {
  const values = await readStat(dir);
  return sum(values, ['active_file', 'inactive_file']);
};

/**
 * Swap a cgroup can really use: what the host has free, within the limits of
 * the group and its parents. Without swap accounting there is no way to tell,
 * so it counts as none.
 * @param {string} dir - Controller directory
 * @param {string} [root] - Cgroup mount
 * @param {string} [meminfo] - Host counters
 * @returns {Promise<number>}
 * Zero when no swap remains available within the hierarchy.
 */
export const swapRoom = async (dir, root = ROOT, meminfo = '/proc/meminfo') => {
  const host = await readFile(meminfo, 'utf8').catch(() => '');
  let free = Number(/^SwapFree:\s+(\d+) kB$/m.exec(host)?.[1] ?? 0) * 1024;
  for (
    let group = dir;
    free > 0 && group.startsWith(`${root}/`);
    group = dirname(group)
  ) {
    const raw = await readFile(join(group, 'memory.swap.max'), 'utf8').catch(
      () => ''
    );
    const max = raw.trim();
    if (max === 'max') {
      continue;
    }
    const used = await memoryCounter(group, 'memory.swap.current');
    if (max === '' || used === null) {
      return 0;
    }
    free = Math.min(free, Math.max(0, Number(max) - used));
  }
  return free;
};

/**
 * What a job's cgroup holds, and what the kernel could take back from it.
 * @param {string} dir - Controller directory
 * @param {string} [root] - Cgroup mount
 * @param {string} [meminfo] - Host counters
 * @returns {Promise<{ softLimit: number | null; psi: number | null; cache: number; unreclaimable: number | null; }>}
 * A sample with unavailable readings preserved as null.
 */
export const readJobMemory = async (dir, root, meminfo) => {
  const [values, softLimit, psi, swap] = await Promise.all([
    readStat(dir),
    memoryCounter(dir, 'memory.high'),
    memoryPressure(join(dir, 'memory.pressure')),
    swapRoom(dir, root, meminfo),
  ]);
  return {
    softLimit,
    psi,
    cache: sum(values, ['active_file', 'inactive_file']),
    // Shared memory is charged as file but can only leave through swap.
    unreclaimable: values.has('anon')
      ? Math.max(0, sum(values, ['anon', 'shmem']) - swap) + sum(values, PINNED)
      : null,
  };
};
