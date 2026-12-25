import { readFile, readlink } from 'node:fs/promises';
import { uptime } from 'node:os';
import { join } from 'node:path';

import {
  COMMAND_PROBE_TIMEOUT_MS,
  STAT_FIELDS,
  SYSTEM_DEFAULTS,
} from '#executor/constants.mjs';

import { runCommand } from './process.mjs';

/** @import { ProcStat } from '#executor/types.d.ts' */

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
    waitedTime: field(16) + field(17),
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
export const readProcStat = async (pid, procRoot = '/proc') => {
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
 * When this machine or container started: a container has the uptime of its
 * host, so the first process says it, counted back from this one.
 *
 * @param {number} now - The current time in ms
 * @returns {Promise<number>} The time in ms
 */
export const nodeStartedAt = async now => {
  const first = await processStartTime(1);
  const own = await processStartTime(process.pid);
  if (first === null || own === null) {
    return now - uptime() * 1000;
  }
  const { clockTicks } = await systemConstants();

  return now - (process.uptime() + (own - first) / clockTicks) * 1000;
};
