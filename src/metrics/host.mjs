import { readdir, readFile, realpath } from 'node:fs/promises';
import {
  arch,
  cpus,
  loadavg,
  networkInterfaces,
  platform,
  uptime,
} from 'node:os';
import { basename, join } from 'node:path';

import {
  cpuTemperature,
  currentLoad,
  fsSize,
  graphics,
  mem,
  networkStats,
} from 'systeminformation';

import { runCommand } from '#core/process.mjs';
import { isGroupKeptOut } from '#core/umask.mjs';

import { GPU_PROBE_EVERY_MS, MIN_VRAM_MB, PSEUDO_FS } from './constants.mjs';

/** @import { Systeminformation } from 'systeminformation' */
/**
 * @import {
 *   DiskStats,
 *   GpuStats,
 *   HostStats,
 *   MemoryStats,
 *   NetworkStats,
 *   SystemInfo,
 * } from './types.d.ts'
 */

const GRAPHICS_PROBE = join(import.meta.dirname, 'graphics-probe.mjs');

/** Where Linux lists the graphics cards. */
const DRM_DIR = '/sys/class/drm';

/**
 * The video memory of each AMD card by PCI address (`0000:03:00.0`), as the
 * amdgpu driver reports it. systeminformation reads it from `lspci`, which
 * gives the card's memory window, often 256 MB, not its memory.
 *
 * @returns {Promise<Map<string, number>>} Bytes by address; none off Linux
 */
const amdVram = async () => {
  /** @type {Map<string, number>} */
  const sizes = new Map();
  const cards = await readdir(DRM_DIR).catch(() => []);

  for (const card of cards.filter(name => /^card\d+$/.test(name))) {
    const device = join(DRM_DIR, card, 'device');

    try {
      const total = await readFile(join(device, 'mem_info_vram_total'), 'utf8');
      const address = await realpath(device);

      sizes.set(basename(address), Number(total.trim()));
    } catch {
      // Only amdgpu has the file.
    }
  }

  return sizes;
};

/**
 * The GPUs. systeminformation starts programs itself, and `clinfo` among them
 * keeps caches in the home. With an agent user it does so from a process of its
 * own, which hands on the umask that the daemon's programs get. What the other
 * calls here start writes nothing.
 *
 * @returns {Promise<Systeminformation.GraphicsData>} The reading
 */
const readGraphics = async () => {
  if (!isGroupKeptOut()) {
    return graphics();
  }
  const { stdout } = await runCommand(process.execPath, [GRAPHICS_PROBE]);

  return JSON.parse(stdout);
};

/** Where Linux counts what each network interface carried. */
const NET_DIR = '/sys/class/net';

/**
 * Throughput from the kernel's counters. systeminformation starts a shell for
 * every interface at every reading.
 *
 * @param {{ root?: string, names?: () => string[], now?: () => number }}
 * [source] - Where the counters are, which interfaces there are and the time
 * @returns {() => Promise<Pick<Systeminformation.NetworkStatsData, 'iface' | 'rx_sec' | 'tx_sec'>[]>}
 * Reads the bytes per second since the previous reading, none at the first
 */
export const linuxNetworkStats = ({
  root = NET_DIR,
  names = () => Object.keys(networkInterfaces()),
  now = Date.now,
} = {}) => {
  /** @type {Map<string, { at: number, rx: number, tx: number }>} */
  const last = new Map();

  /**
   * @param {string} iface - Interface
   * @param {'rx' | 'tx'} way - Received or sent
   * @returns {Promise<number>} The bytes so far
   */
  const bytes = async (iface, way) => {
    const text = await readFile(
      join(root, iface, 'statistics', `${way}_bytes`),
      'utf8'
    );

    return Number(text);
  };

  /**
   * @param {string} iface - Interface
   * @returns {Promise<{ iface: string, rx_sec: number, tx_sec: number }>} Its
   * rates, none when it is gone
   */
  const rate = async iface => {
    const idle = { iface, rx_sec: 0, tx_sec: 0 };
    let reading;

    try {
      const rx = await bytes(iface, 'rx');
      const tx = await bytes(iface, 'tx');
      reading = { at: now(), rx, tx };
    } catch {
      return idle;
    }

    const before = last.get(iface);
    last.set(iface, reading);
    const seconds = before ? (reading.at - before.at) / 1000 : 0;

    // Neither a clock set back nor counters that start again give a rate.
    return before && seconds > 0
      ? {
          iface,
          rx_sec: Math.max(0, reading.rx - before.rx) / seconds,
          tx_sec: Math.max(0, reading.tx - before.tx) / seconds,
        }
      : idle;
  };

  return () => Promise.all(names().map(rate));
};

/** The systeminformation calls used, injectable for tests. */
const SYSTEM_INFO = Object.freeze({
  currentLoad,
  mem,
  fsSize,
  cpuTemperature,
  networkStats: platform() === 'linux' ? linuxNetworkStats() : networkStats,
  graphics: readGraphics,
  amdVram,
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
 * @param {Awaited<ReturnType<SystemInfo['networkStats']>>} network - The network probe's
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
 * The GPUs with memory of their own; an integrated GPU that borrows a few
 * hundred MB of RAM is left out. An AMD card's memory comes from its driver
 * where it reports one.
 *
 * @param {Systeminformation.GraphicsData | null} data - The graphics probe's
 * reading
 * @param {Map<string, number>} amd - AMD cards' memory by PCI address
 * @returns {GpuStats[]} Each GPU's model and memory
 */
const gpuStats = (data, amd) =>
  (data?.controllers ?? [])
    .map(gpu => {
      const address = gpu.busAddress
        ? [...amd.keys()].find(key => key.endsWith(gpu.busAddress ?? ''))
        : undefined;
      const driverBytes = address ? amd.get(address) : undefined;

      return {
        model: gpu.model || gpu.vendor || 'GPU',
        vramBytes: driverBytes ?? (gpu.vram ?? 0) * 2 ** 20,
        shared: driverBytes === undefined && Boolean(gpu.vramDynamic),
      };
    })
    .filter(gpu => !gpu.shared && gpu.vramBytes >= MIN_VRAM_MB * 2 ** 20)
    .map(({ model, vramBytes }) => ({ model, vramBytes }));

/**
 * Probes the GPUs.
 *
 * @param {SystemInfo} info - The systeminformation calls
 * @returns {Promise<GpuStats[]>} The GPUs, none when the probe fails
 */
const readGpus = async info => {
  const data = await probe(() => info.graphics(), null);
  const amd = await probe(async () => info.amdVram?.() ?? new Map(), new Map());

  return gpuStats(data, amd);
};

/** @type {WeakMap<SystemInfo, { at: number, gpus: Promise<GpuStats[]> }>} */
const gpuReadings = new WeakMap();

/**
 * The GPUs, probed again only now and then: the probe runs `nvidia-smi` or
 * `lspci`, and the cards do not change.
 *
 * @param {SystemInfo} info - The systeminformation calls
 * @param {number} now - The time now, in ms
 * @returns {Promise<GpuStats[]>} The GPUs
 */
const cachedGpus = (info, now) => {
  const known = gpuReadings.get(info);

  if (known && now - known.at < GPU_PROBE_EVERY_MS) {
    return known.gpus;
  }

  const gpus = readGpus(info);

  gpuReadings.set(info, { at: now, gpus });

  return gpus;
};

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
  const gpus = await cachedGpus(info, clock.now());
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
    arch: arch(),
    gpus,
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
