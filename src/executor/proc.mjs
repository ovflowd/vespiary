import { readdir, readFile, readlink } from 'node:fs/promises';
import { join } from 'node:path';

import { runCommand } from '#core/process.mjs';

import {
  COMMAND_PROBE_TIMEOUT_MS,
  STAT_FIELDS,
  SYSTEM_DEFAULTS,
} from './constants.mjs';

/** @import { ProcStat } from './types.d.ts' */

/**
 * Parses `/proc/<pid>/stat`. The command name sits in parentheses and may
 * contain spaces or parentheses itself, so fields are counted from the last
 * `)`.
 *
 * @param {string} text - The stat line
 * @returns {ProcStat | null} The fields the executor and metrics use, or null
 * for a malformed line
 */
export const parseProcStat = text => {
  const open = text.indexOf('(');
  const close = text.lastIndexOf(')');
  if (open === -1 || close === -1) {
    return null;
  }

  const fields = text
    .slice(close + 2)
    .trim()
    .split(/\s+/);
  if (fields.length < STAT_FIELDS) {
    return null;
  }

  /**
   * A numeric field by its proc(5) number (`fields[0]` is field 3).
   *
   * @param {number} n - The field number
   * @returns {number} Its value
   */
  const field = n => Number(fields[n - 3]);

  return {
    pid: Number(text.slice(0, open).trim()),
    state: fields[0] ?? '?',
    ppid: field(4),
    pgrp: field(5),
    utime: field(14),
    stime: field(15),
    threads: field(20),
    startTime: field(22),
    rssPages: field(24),
  };
};

/**
 * Reads and parses one process's stat line.
 *
 * @param {number} pid - The process
 * @param {string} [procRoot] - Where proc is mounted
 * @returns {Promise<ProcStat | null>} Its stat, or null when it does not exist
 */
const readProcStat = async (pid, procRoot = '/proc') => {
  try {
    const text = await readFile(join(procRoot, String(pid), 'stat'), 'utf8');

    return parseProcStat(text);
  } catch {
    return null;
  }
};

/** @type {Promise<boolean> | undefined} */
let procAvailable;

/**
 * Whether this platform has a Linux-style /proc, checked once.
 *
 * @returns {Promise<boolean>} True when proc uses this PID namespace
 */
export const procSupported = () => {
  procAvailable ??= (async () => {
    const self = await readlink('/proc/self').catch(() => null);
    return self === String(process.pid);
  })();

  return procAvailable;
};

/**
 * Start time of a process, the stable identity of its pid.
 *
 * @param {number} pid - The process
 * @returns {Promise<number | null>} Clock ticks after boot, or null when it
 * does not exist (or there is no /proc)
 */
export const processStartTime = async pid => {
  const supported = await procSupported();
  if (!supported) {
    return null;
  }
  const stat = await readProcStat(pid);

  return stat ? stat.startTime : null;
};

/**
 * Whether a process or a process group exists, with or without /proc.
 *
 * @param {number} pid - The process, or a group's leader as a negative number
 * @returns {boolean} True when it exists, even as someone else's
 */
export const processExists = pid => {
  try {
    process.kill(pid, 0);

    return true;
  } catch (error) {
    return /** @type {NodeJS.ErrnoException} */ (error).code === 'EPERM';
  }
};

/**
 * Whether `pid` is still the process that was started at `startTime`. A
 * recycled pid has a different start time, and a zombie has already exited.
 * Without /proc, existence alone cannot confirm a recorded start time.
 *
 * @param {number} pid - The process
 * @param {number | null | undefined} startTime - Its start time when it was
 * recorded, if known
 * @returns {Promise<boolean>} True while it runs
 */
export const isProcessAlive = async (pid, startTime) => {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }

  const supported = await procSupported();
  if (!supported) {
    return (
      (startTime === null || startTime === undefined) && processExists(pid)
    );
  }

  const stat = await readProcStat(pid);
  if (!stat || stat.state === 'Z' || stat.state === 'X') {
    return false;
  }

  return startTime === null || startTime === undefined
    ? true
    : stat.startTime === startTime;
};

/**
 * Verifies a persisted process identity before signalling its group.
 *
 * @param {number} pid - Recorded leader
 * @param {number|null|undefined} start - Recorded start ticks
 * @returns {Promise<boolean>} Whether the identity matches
 */
export const verifiedProcess = async (pid, start) =>
  Number.isSafeInteger(start) && isProcessAlive(pid, start);

/**
 * Sends a signal to a whole process group, ignoring groups that are already
 * gone.
 *
 * @param {number | null | undefined} pgid - The group's leader
 * @param {NodeJS.Signals} signal - The signal to send
 * @returns {boolean} Whether the group existed
 */
export const signalGroup = (pgid, signal) => {
  if (!pgid || pgid <= 1) {
    return false;
  }

  try {
    process.kill(-pgid, signal);

    return true;
  } catch {
    return false;
  }
};

/**
 * Every process proc lists.
 *
 * @param {string} [procRoot] - Where proc is mounted
 * @returns {Promise<ProcStat[]>} Their stats, empty without /proc
 */
export const listProcesses = async (procRoot = '/proc') => {
  const entries = await readdir(procRoot).catch(() => []);
  /** @type {ProcStat[]} */
  const stats = [];
  for (const entry of entries.filter(name => /^\d+$/.test(name))) {
    const stat = await readProcStat(Number(entry), procRoot);
    if (stat) {
      stats.push(stat);
    }
  }

  return stats;
};

/**
 * Whether a process group has a member that still runs. A zombie counts for
 * kill(2) until its parent reaps it, which may never happen in a container
 * without an init. A /proc mounted with `hidepid` can hide members, so kill(2)
 * decides when none shows.
 *
 * @param {number} pgid - The group's leader
 * @param {string} [procRoot] - Where proc is mounted
 * @returns {Promise<boolean>} True while one runs; without /proc, while the
 * group exists
 */
export const groupAlive = async (pgid, procRoot) => {
  const supported = await procSupported();
  if (!supported) {
    return processExists(-pgid);
  }
  const processes = await listProcesses(procRoot);
  const members = processes.filter(stat => stat.pgrp === pgid);

  return members.length === 0
    ? processExists(-pgid)
    : members.some(stat => stat.state !== 'Z' && stat.state !== 'X');
};

/**
 * The roots and every descendant of them.
 *
 * @param {ProcStat[]} processes - Every process
 * @param {number[]} roots - The pids to start from
 * @returns {ProcStat[]} The tree's processes, each once
 */
export const processTree = (processes, roots) => {
  const children = Map.groupBy(processes, stat => stat.ppid);
  const byPid = new Map(processes.map(stat => [stat.pid, stat]));
  /** @type {ProcStat[]} */
  const tree = [];
  const seen = new Set();
  const stack = roots.filter(pid => byPid.has(pid));
  for (let pid = stack.pop(); pid !== undefined; pid = stack.pop()) {
    if (seen.has(pid)) {
      continue;
    }

    seen.add(pid);
    const stat = byPid.get(pid);
    if (stat) {
      tree.push(stat);
    }

    stack.push(...(children.get(pid) ?? []).map(child => child.pid));
  }

  return tree;
};

/**
 * One positive number getconf reports, or a fallback.
 *
 * @param {string} name - The getconf variable
 * @param {number} fallback - Used when getconf is missing or answers nonsense
 * @returns {Promise<number>} The value
 */
const getconf = async (name, fallback) => {
  const result = await runCommand('getconf', [name], {
    timeoutMs: COMMAND_PROBE_TIMEOUT_MS,
  });
  const value = Number(result.stdout.trim());

  return Number.isFinite(value) && value > 0 ? value : fallback;
};

/** @type {Promise<{ clockTicks: number, pageSize: number }> | undefined} */
let constants;

/**
 * `CLK_TCK` and the page size, from getconf, asked once.
 *
 * @returns {Promise<{ clockTicks: number, pageSize: number }>} Both, with
 * defaults when getconf is missing
 */
export const systemConstants = () => {
  constants ??= (async () => {
    const clockTicks = await getconf('CLK_TCK', SYSTEM_DEFAULTS.clockTicks);
    const pageSize = await getconf('PAGESIZE', SYSTEM_DEFAULTS.pageSize);

    return { clockTicks, pageSize };
  })();

  return constants;
};

/**
 * The unified (cgroup v2) path of a process, e.g.
 * `/user.slice/user-1000.slice/user@1000.service/app.slice/x.service`.
 *
 * @param {number} pid - The process
 * @returns {Promise<string | null>} The path, or null without cgroup v2 or the
 * process
 */
export const readCgroupPath = async pid => {
  try {
    const text = await readFile(`/proc/${pid}/cgroup`, 'utf8');
    const line = text.split('\n').find(entry => entry.startsWith('0::'));

    return line?.slice(3).trim() || null;
  } catch {
    return null;
  }
};

/**
 * CPU time and memory of a cgroup v2 directory.
 *
 * @param {string} cgroupPath - The cgroup, as `readCgroupPath` gives it
 * @param {string} [root] - Where the cgroup v2 hierarchy is mounted
 * @returns {Promise<{ cpuUsec: number, memoryBytes: number, tasks:number|null, tasksMax:number|null, memoryMax:number|null } | null>} CPU µs
 * and bytes, or null when unreadable
 */
export const readCgroupStats = async (cgroupPath, root = '/sys/fs/cgroup') => {
  try {
    const dir = join(root, cgroupPath);
    const cpu = await readFile(join(dir, 'cpu.stat'), 'utf8');
    const memory = await readFile(join(dir, 'memory.current'), 'utf8');
    /**
     * A missing controller or an unlimited resource reads as null.
     *
     * @param {string} file - A cgroup counter or ceiling
     * @returns {Promise<number|null>} The finite value, if present
     */
    const counter = async file => {
      const value = await readFile(join(dir, file), 'utf8').catch(() => 'max');
      return Number.isFinite(Number(value)) ? Number(value) : null;
    };
    const tasks = await counter('pids.current');
    const tasksMax = await counter('pids.max');
    const memoryMax = await counter('memory.max');
    const usage = /^usage_usec\s+(\d+)/m.exec(cpu);

    return {
      cpuUsec: Number(usage?.[1] ?? 0),
      memoryBytes: Number(memory.trim()),
      tasks,
      tasksMax,
      memoryMax,
    };
  } catch {
    return null;
  }
};

/**
 * CPU and memory of a job's cgroup, which also counts daemons an agent forked
 * into a new session.
 *
 * @param {number} pid - A process of the job
 * @returns {ReturnType<typeof readCgroupStats>} The
 * cgroup's figures, or null when it has none
 */
export const cgroupUsage = async pid => {
  const cgroup = await readCgroupPath(pid);
  if (cgroup === null) {
    return null;
  }

  return readCgroupStats(cgroup);
};
