import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";

import { readJsonFile } from "../executor/files.js";
import {
  isProcessAlive,
  listProcesses,
  processTree,
  readCgroupPath,
  readCgroupStats,
  systemConstants,
} from "../executor/proc.js";
import { readJobSummary, stateDir } from "../executor/state.js";

/** @import { Paths } from '../core/paths.js' */
/** @import { ProcStat } from '../executor/proc.js' */
/** @import { PidInfo } from '../executor/wrapper.js' */

/**
 * @typedef {object} ProcessSample
 * @property {string} id
 * @property {number | null} cpuPct     null on the first reading (a rate needs two)
 * @property {number} rssBytes
 * @property {number | null} diskBytes
 * @property {number} processes
 * @property {'cgroup' | 'proc'} source
 */

const MAX_WALK_ENTRIES = 500_000;

/**
 * Bytes on disk under a directory, like `du -s` (hard links counted once, symlinks not followed). Stops counting
 * after `MAX_WALK_ENTRIES` entries so a huge node_modules cannot stall the sampler.
 * @param {string} dir
 * @returns {Promise<number | null>}
 */
export async function directorySize(dir) {
  let total = 0;
  let seen = 0;
  const inodes = new Set();
  const stack = [dir];
  while (stack.length > 0 && seen < MAX_WALK_ENTRIES) {
    const current = /** @type {string} */ (stack.pop());
    let info;
    try {
      info = await lstat(current);
    } catch {
      continue;
    }
    seen += 1;
    if (info.nlink > 1) {
      const key = `${info.dev}:${info.ino}`;
      if (inodes.has(key)) continue;
      inodes.add(key);
    }
    total += info.blocks * 512;
    if (!info.isDirectory()) continue;
    let entries;
    try {
      entries = await readdir(current);
    } catch {
      continue;
    }
    for (const entry of entries) stack.push(join(current, entry));
  }
  return seen === 0 ? null : total;
}

/**
 * @param {ProcStat[]} all
 * @param {number[]} roots
 */
async function treeUsage(all, roots) {
  const { clockTicks, pageSize } = await systemConstants();
  const tree = processTree(all, roots);
  let ticks = 0;
  let rss = 0;
  for (const stat of tree) {
    ticks += stat.utime + stat.stime;
    rss += stat.rssPages * pageSize;
  }
  return { cpuUsec: (ticks / clockTicks) * 1e6, rssBytes: rss, processes: tree.length };
}

/**
 * Samples CPU and memory of the jobs this node runs (from the executor's own state files, so it works in every
 * cluster mode) and of any extra process roots (the orchestrator's tmux pane). Jobs under systemd are read from their
 * cgroup, which also counts daemons an agent forked into a new session; detached jobs from their /proc process tree.
 * @param {{ paths: Paths, diskEveryMs?: number, now?: () => number }} options
 */
export function createProcessSampler({ paths, diskEveryMs = 5 * 60_000, now = Date.now }) {
  /** @type {Map<string, { at: number, cpu: number }>} cpu in µs */
  const previous = new Map();
  /** @type {Map<string, { at: number, bytes: number | null }>} */
  const disk = new Map();

  /**
   * @param {string} key
   * @param {number} cpuUsec
   */
  const rate = (key, cpuUsec) => {
    const at = now();
    const before = previous.get(key);
    previous.set(key, { at, cpu: cpuUsec });
    if (!before || at <= before.at || cpuUsec < before.cpu) return null;
    return Math.round(((cpuUsec - before.cpu) / ((at - before.at) * 1000)) * 10_000) / 100;
  };

  /**
   * @param {string} id
   * @param {string | null} worktree
   */
  const diskUsage = async (id, worktree) => {
    if (!worktree) return null;
    const cached = disk.get(id);
    if (cached && now() - cached.at < diskEveryMs) return cached.bytes;
    const bytes = await directorySize(worktree);
    disk.set(id, { at: now(), bytes });
    return bytes;
  };

  return {
    /**
     * @param {{ orchestratorPid?: number | null }} [extra]
     * @returns {Promise<{ jobs: ProcessSample[], orchestrator: ProcessSample | null }>}
     */
    async sample(extra = {}) {
      /** @type {string[]} */
      let entries;
      try {
        entries = await readdir(stateDir(paths));
      } catch {
        entries = [];
      }
      /** @type {ProcStat[] | null} */
      let cache = null;
      const processes = async () => {
        if (cache === null) cache = await listProcesses();
        return cache;
      };
      /** @type {ProcessSample[]} */
      const jobs = [];
      const active = new Set();
      for (const name of entries) {
        if (!name.endsWith(".json")) continue;
        const id = name.slice(0, -".json".length);
        const state = await readJobSummary(paths, id);
        if (state?.phase !== "launched") continue;
        // Written by the job (as the agent user, when isolated): read without following links.
        /** @type {PidInfo | null} */
        const pid = await readJsonFile(paths.job(id).pidfile);
        if (!pid || !Number.isInteger(pid.pid)) continue;
        const alive = await isProcessAlive(pid.pid, pid.startTime);
        if (!alive) continue;
        active.add(id);
        const diskBytes = await diskUsage(id, state.worktree);
        if (state.launcher === "systemd" || state.launcher === "isolated") {
          const cgroup = await readCgroupPath(pid.pid);
          let stats = null;
          if (cgroup !== null) stats = await readCgroupStats(cgroup);
          if (stats) {
            jobs.push({
              id,
              cpuPct: rate(id, stats.cpuUsec),
              rssBytes: stats.memoryBytes,
              diskBytes,
              processes: 0,
              source: "cgroup",
            });
            continue;
          }
        }
        const roots = /** @type {number[]} */ ([pid.pid, pid.agentPid].filter((value) => Number.isInteger(value)));
        const listed = await processes();
        const usage = await treeUsage(listed, roots);
        jobs.push({
          id,
          cpuPct: rate(id, usage.cpuUsec),
          rssBytes: usage.rssBytes,
          diskBytes,
          processes: usage.processes,
          source: "proc",
        });
      }
      for (const key of previous.keys()) {
        if (key !== "orchestrator" && !active.has(key)) previous.delete(key);
      }
      for (const key of disk.keys()) if (!active.has(key)) disk.delete(key);

      /** @type {ProcessSample | null} */
      let orchestrator = null;
      if (extra.orchestratorPid) {
        const listed = await processes();
        const usage = await treeUsage(listed, [extra.orchestratorPid]);
        if (usage.processes > 0) {
          orchestrator = {
            id: "orchestrator",
            cpuPct: rate("orchestrator", usage.cpuUsec),
            rssBytes: usage.rssBytes,
            diskBytes: null,
            processes: usage.processes,
            source: "proc",
          };
        }
      } else {
        previous.delete("orchestrator");
      }
      return { jobs, orchestrator };
    },
  };
}
