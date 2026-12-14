import { cpus, loadavg, uptime } from "node:os";

import { cpuTemperature, currentLoad, fsSize, mem, networkStats } from "systeminformation";

/**
 * @typedef {object} HostStats
 * @property {number} at
 * @property {{ pct: number, cores: number }} cpu
 * @property {[number, number, number]} load
 * @property {{ total: number, used: number, available: number, swapTotal: number, swapUsed: number }} memory
 * @property {{ mount: string, fs: string, size: number, used: number, pct: number }[]} disks
 * @property {{ main: number | null, max: number | null }} temperature
 * @property {{ iface: string, rxPerSec: number, txPerSec: number }[]} network
 * @property {number} uptimeSec
 */

/** The systeminformation calls used, injectable for tests. */
export const SYSTEM_INFO = { currentLoad, mem, fsSize, cpuTemperature, networkStats };

const PSEUDO_FS = /^(tmpfs|devtmpfs|overlay|squashfs|ramfs|proc|sysfs|nsfs|efivarfs|fuse\..*)$/;

/** @param {number | null | undefined} value */
const finite = (value) => (typeof value === "number" && Number.isFinite(value) ? value : null);

/**
 * One reading of the host. Every probe is independent: a failing one (no sensors in a VM, no /sys in a container)
 * leaves its part empty instead of failing the whole sample.
 * @param {typeof SYSTEM_INFO} [info]
 * @param {{ now: () => number }} [clock]
 * @returns {Promise<HostStats>}
 */
export async function collectHostStats(info = SYSTEM_INFO, clock = { now: Date.now }) {
  const load = await info.currentLoad().catch(() => null);
  const memory = await info.mem().catch(() => null);
  const disks = await info.fsSize().catch(() => []);
  const temperature = await info.cpuTemperature().catch(() => null);
  const network = await info.networkStats("*").catch(() => []);
  const [load1 = 0, load5 = 0, load15 = 0] = loadavg();
  return {
    at: clock.now(),
    cpu: { pct: round(load?.currentLoad ?? 0), cores: cpus().length },
    load: [round(load1), round(load5), round(load15)],
    memory: {
      total: memory?.total ?? 0,
      // `used` counts page cache; what is in use by processes is total minus available.
      used: memory ? memory.total - memory.available : 0,
      available: memory?.available ?? 0,
      swapTotal: memory?.swaptotal ?? 0,
      swapUsed: memory?.swapused ?? 0,
    },
    disks: disks
      .filter((disk) => disk.size > 0 && !PSEUDO_FS.test(disk.type ?? ""))
      .map((disk) => ({ mount: disk.mount, fs: disk.fs, size: disk.size, used: disk.used, pct: round(disk.use ?? 0) })),
    temperature: { main: finite(temperature?.main), max: finite(temperature?.max) },
    network: network
      .filter((entry) => entry.iface !== "lo")
      .map((entry) => ({
        iface: entry.iface,
        rxPerSec: Math.max(0, Math.round(entry.rx_sec ?? 0)),
        txPerSec: Math.max(0, Math.round(entry.tx_sec ?? 0)),
      })),
    uptimeSec: Math.round(uptime()),
  };
}

/** @param {number} value */
const round = (value) => Math.round(value * 100) / 100;

/**
 * The disk Vespiary's data lives on: the mount with the longest prefix of `path`.
 * @param {HostStats['disks']} disks
 * @param {string} path
 */
export function diskFor(disks, path) {
  return (
    disks
      .filter(
        (disk) => path === disk.mount || path.startsWith(disk.mount.endsWith("/") ? disk.mount : `${disk.mount}/`),
      )
      .toSorted((a, b) => b.mount.length - a.mount.length)[0] ?? null
  );
}
