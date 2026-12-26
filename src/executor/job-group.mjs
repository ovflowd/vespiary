/**
 * The control group systemd starts an isolated job's wrapper in. The kernel
 * keeps its list of processes and an unprivileged process cannot leave it, so
 * it says what the job's own files cannot: whether the job still runs.
 */
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import { isNotFound } from '#core/file-entry.mjs';

import { AGENT_DROP_INS, KILL_ROUNDS, KILL_ROUND_MS } from './constants.mjs';

/** @import { JobGroups } from './types.d.ts' */

/** Cgroup v2 alone, v2 beside v1, and the v1 hierarchy systemd keeps. */
const MOUNTS = [
  '/sys/fs/cgroup',
  '/sys/fs/cgroup/unified',
  '/sys/fs/cgroup/systemd',
];

/** A unit of the agent launcher, wherever systemd put it. */
export const AGENT_GROUP =
  /^\/sys\/fs\/cgroup(?:\/[^/.][^/]*)*\/vespiary-agent@[^/]+\.service$/;

/**
 * The paths `/proc/<pid>/cgroup` names in the hierarchies systemd manages.
 *
 * @param {string} text - The file
 * @returns {string[]} One path, or one for v1 and one for v2
 */
export const groupPaths = text =>
  text
    .split('\n')
    .flatMap(line => /^(?:0:|\d+:name=systemd):(\/.*)$/.exec(line)?.[1] ?? []);

/**
 * A file of a control group.
 *
 * @param {string} group - The group's directory
 * @param {string} name - The file
 * @returns {Promise<string | null>} Its text, or null when there is none: the
 * group is gone, or this cgroup version has no such file
 */
const groupFile = async (group, name) => {
  try {
    const text = await readFile(join(group, name), 'utf8');

    return text;
  } catch (error) {
    const { code } = /** @type {NodeJS.ErrnoException} */ (error);
    if (isNotFound(error) || code === 'ENODEV') {
      return null;
    }

    throw error;
  }
};

/**
 * Whether a control group, or one below it, has a process. systemd removes the
 * group of a unit that ended, so a missing one has none.
 *
 * @param {string} group - The group's directory
 * @returns {Promise<boolean>} False only when the kernel says so
 */
export const groupRuns = async group => {
  const events = await groupFile(group, 'cgroup.events');
  if (events !== null) {
    return !/^populated 0$/m.test(events);
  }

  // Cgroup v1 has no events file.
  const processes = await groupFile(group, 'cgroup.procs');

  return Boolean(processes?.trim());
};

/**
 * The directory of the control group a process is in.
 *
 * @param {number} pid - A process that runs
 * @returns {Promise<string | null>} The directory, or null when this process
 * cannot see it: `/proc` hides other users' processes, or no cgroup hierarchy
 * is mounted
 */
export const groupOf = async pid => {
  const text = await readFile(`/proc/${pid}/cgroup`, 'utf8').catch(() => '');
  for (const path of groupPaths(text)) {
    for (const mount of MOUNTS) {
      const group = join(mount, path);
      const runs = await groupRuns(group).catch(() => false);
      if (runs) {
        return group;
      }
    }
  }

  return null;
};

/**
 * Kills every process of a control group until the kernel says that none is
 * left, for a caller that may signal them but not write to the group. A dying
 * process leaves the list before the group counts as empty.
 *
 * @param {string} group - The group's directory
 * @returns {Promise<void>}
 */
export const killGroup = async group => {
  for (let round = 0; round < KILL_ROUNDS; round += 1) {
    const runs = await groupRuns(group);
    if (!runs) {
      return;
    }

    const text = await groupFile(group, 'cgroup.procs');
    // 0 is a process of another PID namespace, and as an argument to kill()
    // the caller's own process group.
    const pids = (text ?? '')
      .split('\n')
      .map(Number)
      .filter(pid => pid > 1);
    for (const pid of pids) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // It ended by itself.
      }
    }

    await sleep(KILL_ROUND_MS);
  }
};

/**
 * Whether the agent user runs processes of its own outside the launcher's
 * units, under a service manager the owner did not set up. The documented
 * Docker for jobs needs that manager, and a drop-in of the launcher's unit
 * names its socket.
 *
 * @param {number} uid - The agent user
 * @returns {Promise<boolean>} True when it does
 */
export const unexpectedManager = async uid => {
  const slices = await Promise.all(
    MOUNTS.map(mount =>
      groupRuns(join(mount, 'user.slice', `user-${uid}.slice`)).catch(
        () => false
      )
    )
  );
  if (!slices.includes(true)) {
    return false;
  }

  const names = await readdir(AGENT_DROP_INS).catch(() => []);
  for (const name of names) {
    const text = await readFile(join(AGENT_DROP_INS, name), 'utf8').catch(
      () => ''
    );
    if (/^Environment=.*\bDOCKER_HOST=/m.test(text)) {
      return false;
    }
  }

  return true;
};

/** @type {JobGroups} */
export const jobGroups = { groupOf, groupRuns, unexpectedManager };
