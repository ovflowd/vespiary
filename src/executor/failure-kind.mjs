import { statfs } from 'node:fs/promises';

import { DamagedCloneError } from './errors.mjs';
import { timedOut } from './failure.mjs';
import { JailError } from './git-jail/index.mjs';
import { gaveNoAnswer } from './git.mjs';

/** @import { FailureKind } from '#services/types.d.ts' */
/** @import { JobStatus, TrackedJob } from './types.d.ts' */

const FULL_CODES = new Set(['ENOSPC', 'EDQUOT']);

/**
 * The code ENOSPC alone does not count: a limit on file watchers has it too.
 * Git and SQLite have words of their own for a write that found no room.
 */
export const FULL_DISK =
  /no space left on device|disk quota exceeded|out of diskspace|database or disk is full/i;

/** A check that fails with less free space than this ran on a full disk. */
const LOW_DISK_BYTES = 256 * 2 ** 20;

/**
 * Whether an error comes from a disk without free space.
 *
 * @param {unknown} error - Anything thrown
 * @returns {boolean} True for a full disk or a used up quota
 */
export const isDiskFull = error => {
  const { code, message } = /** @type {NodeJS.ErrnoException} */ (error ?? {});
  return FULL_CODES.has(String(code)) || FULL_DISK.test(message ?? '');
};

/**
 * What kept a node from doing its part, as far as an error tells.
 *
 * @param {unknown} error - Anything thrown
 * @returns {FailureKind | undefined} Its kind, or nothing if the work itself
 * may be at fault
 */
export const errorKind = error => {
  if (isDiskFull(error)) {
    return 'disk';
  }
  if (error instanceof JailError) {
    return 'sandbox';
  }
  return error instanceof DamagedCloneError || gaveNoAnswer(error)
    ? 'git'
    : undefined;
};

/**
 * What ended a job that did not succeed, besides its own work.
 *
 * @param {Pick<TrackedJob, 'stopping' | 'endedByRestart'>} item - The job
 * @param {JobStatus | null} status - Its status, or null when the wrapper died
 * without one
 * @param {{ resource: string | null | undefined, message: string }} failure
 * - The limit it ran into, and what the failure says
 * @returns {FailureKind | undefined} Its kind, or nothing if the work may be at
 * fault
 */
export const exitKind = (item, status, { resource, message }) => {
  if (resource) {
    return resource.startsWith('ran out of memory') ? 'memory' : 'tasks';
  }
  if (item.stopping === 'memory-pause') {
    return 'pressure';
  }
  if (item.stopping === 'stalled') {
    return 'stalled';
  }
  if (timedOut(item, status)) {
    return 'timeout';
  }
  // Nobody asked this daemon to stop it, so the system did, for example to
  // restart. SIGKILL alone does not say who sent it: `timeout -k` does too.
  if (!status || status.reason === 'cancelled') {
    return item.endedByRestart ? 'connection' : 'process';
  }
  if (FULL_DISK.test(message)) {
    return 'disk';
  }
  if (status.reason === 'spawn-error') {
    return 'start';
  }
  return status.reason === 'setup-error' &&
    !message.startsWith('blocked: gate failing')
    ? 'setup'
    : undefined;
};

/**
 * @param {string} folder - Any folder of a file system
 * @returns {Promise<number>} Free bytes, without a limit if nobody knows
 */
const freeBytes = async folder => {
  const info = await statfs(folder).catch(() => null);
  return info ? info.bavail * info.bsize : Infinity;
};

/**
 * @param {string[]} folders - Where something writes
 * @param {(folder: string) => Promise<number>} [free] - Free bytes there
 * @returns {Promise<boolean>} Whether one of them has next to no room
 */
export const lowOnDisk = async (folders, free = freeBytes) => {
  const left = await Promise.all(folders.map(free));
  return left.some(bytes => bytes < LOW_DISK_BYTES);
};

/**
 * Whether a check failed because the disk was full. Its output alone does not
 * say so, since a test can print the same words.
 *
 * @param {string[]} streams - The end of each output
 * @param {string[]} folders - Where it writes
 * @param {(folder: string) => Promise<number>} [free] - Free bytes there
 * @returns {Promise<boolean>} Whether another try can end differently
 */
export const metFullDisk = async (streams, folders, free = freeBytes) => {
  if (!FULL_DISK.test(streams.join('\n'))) {
    return false;
  }
  const low = await lowOnDisk(folders, free);
  return low;
};
