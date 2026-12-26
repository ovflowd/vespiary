import { readFileSync } from 'node:fs';

import { parseProcStat } from '#core/proc.mjs';

/** @import { ProcStat } from '#executor/wrapper-types.d.ts' */

/**
 * Reads proc data that may disappear when a child exits.
 * @param {string} path - File in the mounted proc filesystem
 * @returns {string}
 */
export function readProc(path) {
  try {
    return readFileSync(`/proc/${path}`, 'utf8');
  } catch {
    return '';
  }
}

/**
 * Reads namespace IDs in order from the proc mount's namespace inward.
 * @param {string} status - A proc status file
 * @param {'NSpid' | 'NSpgid'} field - The ID to read
 * @returns {number[]}
 */
export function namespaceIds(status, field) {
  const values = status.match(new RegExp(`^${field}:[ \t]+([\\d \t]+)$`, 'm'));
  return values?.[1]?.trim().split(/\s+/).map(Number) ?? [];
}

/**
 * Resolves a newly spawned child in the proc mount's namespace.
 * @param {number} pid - Child PID in the runner's namespace
 * @param {number[]} self - Runner's PIDs in proc
 * @returns {ProcStat | null}
 */
export function launchedChild(pid, self) {
  const [runner] = self;
  if (runner === undefined) {
    return null;
  }
  // The kernel reports this thread's children in proc's namespace.
  const candidates =
    self.length === 1
      ? [String(pid)]
      : readProc(`${runner}/task/${runner}/children`).trim().split(/\s+/);
  for (const candidate of candidates.filter(Boolean)) {
    const stat = parseProcStat(readProc(`${candidate}/stat`));
    const ids = namespaceIds(readProc(`${candidate}/status`), 'NSpid');
    if (stat?.ppid === runner && ids[self.length - 1] === pid) {
      return stat;
    }
  }
  return null;
}

/**
 * The PID to use for observations only. Signals always take the local PID.
 * @param {number | undefined} pid - A direct child's PID in this namespace
 * @param {number} [parent] - Parent's PID in proc, defaults to this process
 * @returns {number | undefined}
 */
export function childProcPid(pid, parent) {
  const self = namespaceIds(readProc(`${parent ?? 'self'}/status`), 'NSpid');
  if (self.length < 2 || !pid) {
    return pid;
  }
  return launchedChild(pid, self)?.pid;
}
