import { cpus, loadavg, uptime } from 'node:os';

import {
  cpuTemperature,
  currentLoad,
  fsSize,
  mem,
  networkStats,
} from 'systeminformation';

import { PSEUDO_FS } from './constants.mjs';

/** @import { Systeminformation } from 'systeminformation' */
/**
 * @import {
 *   DiskStats,
 *   HostStats,
 *   MemoryStats,
 *   NetworkStats,
 *   SystemInfo,
 * } from './types.d.ts'
 */

/** The systeminformation calls used, injectable for tests. */
export const SYSTEM_INFO = Object.freeze({
  currentLoad,
  mem,
  fsSize,
  cpuTemperature,
  networkStats,
});

/**
 * Rounds to two decimals.
 *
 * @param {number} value - The value to round
 * @returns {number} The rounded value
 */
const round = value => Math.round(value * 100) / 100;

/**
 * A reading, or null when the probe did not give a finite number.
 *
 * @param {number | null | undefined} value - The probe's reading
 * @returns {number | null} The finite reading, or null
 */
const finite = value =>
  typeof value === 'number' && Number.isFinite(value) ? value : null;

/**
 * Runs one probe; a failing one (no sensors in a VM, no /sys in a container)
 * gives its fallback instead of failing the whole sample.
 *
 * @template T
 * @param {() => Promise<T>} read - The probe
 * @param {T} fallback - What a failed probe reads as
 * @returns {Promise<T>} The reading or the fallback
 */
const probe = async (read, fallback) => {
  try {
    return await read();
  } catch {
    return fallback;
  }
};

/**
 * Memory figures. systeminformation's `used` counts page cache; what is in
 * use by processes is total minus available.
 *
 * @param {Systeminformation.MemData | null} memory - The memory probe's reading
 * @returns {MemoryStats} The memory figures, zero when unknown
 */
const memoryStats = memory => ({
  total: memory?.total ?? 0,
  used: memory ? memory.total - memory.available : 0,
  available: memory?.available ?? 0,
  swapTotal: memory?.swaptotal ?? 0,
  swapUsed: memory?.swapused ?? 0,
});

/**
 * Real filesystems with a size.
 *
 * @param {Systeminformation.FsSizeData[]} disks - The filesystem probe's
 * reading
 * @returns {DiskStats[]} The filesystems that hold data
 */
const diskStats = disks =>
  disks
    .filter(disk => disk.size > 0 && !PSEUDO_FS.test(disk.type ?? ''))
    .map(disk => ({
      mount: disk.mount,
      fs: disk.fs,
      size: disk.size,
      used: disk.used,
      pct: round(disk.use ?? 0),
    }));

/**
 * Throughput of every interface but loopback.
 *
 * @param {Systeminformation.NetworkStatsData[]} network - The network probe's
 * reading
 * @returns {NetworkStats[]} Bytes per second each way
 */
const networkRates = network =>
  network
    .filter(entry => entry.iface !== 'lo')
    .map(entry => ({
      iface: entry.iface,
      rxPerSec: Math.max(0, Math.round(entry.rx_sec ?? 0)),
      txPerSec: Math.max(0, Math.round(entry.tx_sec ?? 0)),
    }));

/**
 * One reading of the host. Every probe is independent, so a failing one only
 * leaves its own part empty.
 *
 * @param {SystemInfo} [info] - The systeminformation calls
 * @param {{ now: () => number }} [clock] - When the reading is taken
 * @returns {Promise<HostStats>} The reading
 */
export const collectHostStats = async (
  info = SYSTEM_INFO,
  clock = { now: Date.now }
) => {
  const load = await probe(() => info.currentLoad(), null);
  const memory = await probe(() => info.mem(), null);
  const disks = await probe(() => info.fsSize(), []);
  const temperature = await probe(() => info.cpuTemperature(), null);
  const network = await probe(() => info.networkStats('*'), []);
  const [load1 = 0, load5 = 0, load15 = 0] = loadavg();

  return {
    at: clock.now(),
    cpu: { pct: round(load?.currentLoad ?? 0), cores: cpus().length },
    load: [round(load1), round(load5), round(load15)],
    memory: memoryStats(memory),
    disks: diskStats(disks),
    temperature: {
      main: finite(temperature?.main),
      max: finite(temperature?.max),
    },
    network: networkRates(network),
    uptimeSec: Math.round(uptime()),
  };
};

/**
 * Whether a path lies on a mount point.
 *
 * @param {string} mount - The mount point
 * @param {string} path - The path
 * @returns {boolean} True when the path is the mount or below it
 */
const isUnder = (mount, path) =>
  path === mount || path.startsWith(mount.endsWith('/') ? mount : `${mount}/`);

/**
 * The disk Vespiary's data lives on: the mount with the longest prefix of
 * `path`.
 *
 * @param {DiskStats[]} disks - The host's filesystems
 * @param {string} path - The data directory
 * @returns {DiskStats | null} The filesystem, or null when none holds the path
 */
export const diskFor = (disks, path) =>
  disks
    .filter(disk => isUnder(disk.mount, path))
    .toSorted((a, b) => b.mount.length - a.mount.length)[0] ?? null;
