import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

import { runCommand } from "../core/process.js";

/**
 * @typedef {object} ProcStat
 * @property {number} pid
 * @property {string} state       R, S, D, Z, ...
 * @property {number} ppid
 * @property {number} pgrp
 * @property {number} utime       clock ticks
 * @property {number} stime       clock ticks
 * @property {number} startTime   clock ticks after boot (stable identity of a pid)
 * @property {number} rssPages
 */

/**
 * Parses `/proc/<pid>/stat`. The command name sits in parentheses and may contain spaces or parentheses itself, so
 * fields are counted from the last `)`.
 * @param {string} text
 * @returns {ProcStat | null}
 */
export function parseProcStat(text) {
  const open = text.indexOf("(");
  const close = text.lastIndexOf(")");
  if (open === -1 || close === -1) return null;
  const pid = Number(text.slice(0, open).trim());
  const fields = text
    .slice(close + 2)
    .trim()
    .split(/\s+/);
  // fields[0] is field 3 of proc(5).
  const field = (/** @type {number} */ n) => Number(fields[n - 3]);
  if (fields.length < 22) return null;
  return {
    pid,
    state: fields[0] ?? "?",
    ppid: field(4),
    pgrp: field(5),
    utime: field(14),
    stime: field(15),
    startTime: field(22),
    rssPages: field(24),
  };
}

/**
 * @param {number} pid
 * @param {string} [procRoot]
 * @returns {Promise<ProcStat | null>}
 */
export async function readProcStat(pid, procRoot = "/proc") {
  try {
    const text = await readFile(join(procRoot, String(pid), "stat"), "utf8");
    return parseProcStat(text);
  } catch {
    return null;
  }
}

const hasProc = async () => {
  try {
    await readFile("/proc/self/stat", "utf8");
    return true;
  } catch {
    return false;
  }
};

/** @type {Promise<boolean> | undefined} */
let procAvailable;

/** Whether this platform has a Linux-style /proc. */
export function procSupported() {
  procAvailable ??= hasProc();
  return procAvailable;
}

/**
 * Start time of a process, or null when it does not exist (or there is no /proc).
 * @param {number} pid
 */
export async function processStartTime(pid) {
  const stat = await readProcStat(pid);
  return stat ? stat.startTime : null;
}

/**
 * Whether `pid` is still the process that was started at `startTime`. A recycled pid has a different start time, and
 * a zombie has already exited. Without /proc only existence can be checked.
 * @param {number} pid
 * @param {number | null | undefined} startTime
 */
export async function isProcessAlive(pid, startTime) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  const supported = await procSupported();
  if (!supported) {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      return /** @type {NodeJS.ErrnoException} */ (error).code === "EPERM";
    }
  }
  const stat = await readProcStat(pid);
  if (!stat || stat.state === "Z" || stat.state === "X") return false;
  return startTime === null || startTime === undefined || stat.startTime === startTime;
}

/**
 * Sends a signal to a whole process group, ignoring groups that are already gone.
 * @param {number | null | undefined} pgid
 * @param {NodeJS.Signals} signal
 * @returns {boolean} whether the group existed
 */
export function signalGroup(pgid, signal) {
  if (!pgid || pgid <= 1) return false;
  try {
    process.kill(-pgid, signal);
    return true;
  } catch {
    return false;
  }
}

/**
 * @param {string} [procRoot]
 * @returns {Promise<ProcStat[]>}
 */
export async function listProcesses(procRoot = "/proc") {
  let entries;
  try {
    entries = await readdir(procRoot);
  } catch {
    return [];
  }
  /** @type {ProcStat[]} */
  const out = [];
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    const stat = await readProcStat(Number(entry), procRoot);
    if (stat) out.push(stat);
  }
  return out;
}

/**
 * The root and every descendant of it.
 * @param {ProcStat[]} processes
 * @param {number[]} roots
 * @returns {ProcStat[]}
 */
export function processTree(processes, roots) {
  /** @type {Map<number, ProcStat[]>} */
  const children = new Map();
  for (const stat of processes) {
    const list = children.get(stat.ppid) ?? [];
    list.push(stat);
    children.set(stat.ppid, list);
  }
  const byPid = new Map(processes.map((stat) => [stat.pid, stat]));
  /** @type {ProcStat[]} */
  const out = [];
  const seen = new Set();
  const stack = roots.filter((pid) => byPid.has(pid));
  while (stack.length > 0) {
    const pid = /** @type {number} */ (stack.pop());
    if (seen.has(pid)) continue;
    seen.add(pid);
    const stat = byPid.get(pid);
    if (stat) out.push(stat);
    for (const child of children.get(pid) ?? []) stack.push(child.pid);
  }
  return out;
}

/** @type {Promise<{ clockTicks: number, pageSize: number }> | undefined} */
let constants;

/** `CLK_TCK` and the page size, from getconf (100 and 4096 when it is missing). */
export function systemConstants() {
  constants ??= (async () => {
    const ticks = await runCommand("getconf", ["CLK_TCK"], { timeoutMs: 5000 });
    const page = await runCommand("getconf", ["PAGESIZE"], { timeoutMs: 5000 });
    const clockTicks = Number(ticks.stdout.trim());
    const pageSize = Number(page.stdout.trim());
    return {
      clockTicks: Number.isFinite(clockTicks) && clockTicks > 0 ? clockTicks : 100,
      pageSize: Number.isFinite(pageSize) && pageSize > 0 ? pageSize : 4096,
    };
  })();
  return constants;
}

/**
 * The unified (cgroup v2) path of a process, e.g. `/user.slice/user-1000.slice/user@1000.service/app.slice/x.service`.
 * @param {number} pid
 * @returns {Promise<string | null>}
 */
export async function readCgroupPath(pid) {
  try {
    const text = await readFile(`/proc/${pid}/cgroup`, "utf8");
    const line = text.split("\n").find((entry) => entry.startsWith("0::"));
    return line ? line.slice(3).trim() || null : null;
  } catch {
    return null;
  }
}

/**
 * CPU time (µs) and memory of a cgroup v2 directory.
 * @param {string} cgroupPath
 * @param {string} [root]
 * @returns {Promise<{ cpuUsec: number, memoryBytes: number } | null>}
 */
export async function readCgroupStats(cgroupPath, root = "/sys/fs/cgroup") {
  try {
    const dir = join(root, cgroupPath);
    const cpu = await readFile(join(dir, "cpu.stat"), "utf8");
    const memory = await readFile(join(dir, "memory.current"), "utf8");
    const usage = /^usage_usec\s+(\d+)/m.exec(cpu);
    return { cpuUsec: Number(usage?.[1] ?? 0), memoryBytes: Number(memory.trim()) };
  } catch {
    return null;
  }
}
