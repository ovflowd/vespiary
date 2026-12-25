import { readdir } from 'node:fs/promises';

import { readProcStat, processExists, procSupported } from './proc.mjs';

/** @import { ProcStat } from '#executor/types.d.ts' */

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
