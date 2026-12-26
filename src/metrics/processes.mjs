import { readdir } from 'node:fs/promises';

import { cgroupUsage } from '#core/cgroup-stats.mjs';
import { readJsonFile } from '#core/fs.mjs';
import { isProcessAlive, procSupported, systemConstants } from '#core/proc.mjs';
import { listProcesses, processTree } from '#core/process-tree.mjs';
import { PID_MAX_BYTES } from '#executor/job-files.mjs';
import { readJobSummary, stateDir } from '#executor/state.mjs';

import { DISK_EVERY_MS, ORCHESTRATOR_ID } from './constants.mjs';
import { createCpuRates, createDiskSizes } from './trackers.mjs';

/** @import { Paths } from '#core/types.d.ts' */
/** @import { PidInfo, ProcStat } from '#executor/types.d.ts' */
/**
 * @import {
 *   LiveJob,
 *   ProcessSample,
 *   ProcessSampler,
 *   ProcessSamplerOptions,
 *   ProcessSnapshot,
 *   SampleDeps,
 *   TreeUsage,
 * } from './types.d.ts'
 */

/**
 * Summed CPU time and resident memory of a process tree.
 *
 * @param {ProcStat[]} all - Every process on the host
 * @param {number[]} roots - The tree's root pids
 * @returns {Promise<TreeUsage>} CPU time in µs, RSS in bytes and the process
 * count
 */
const treeUsage = async (all, roots) => {
  const { clockTicks, pageSize } = await systemConstants();
  const tree = processTree(all, roots);
  let ticks = 0;
  let rss = 0;
  for (const stat of tree) {
    ticks += stat.utime + stat.stime;
    rss += stat.rssPages * pageSize;
  }

  return {
    cpuUsec: (ticks / clockTicks) * 1e6,
    rssBytes: rss,
    tasks: tree.reduce((sum, stat) => sum + (stat.threads ?? 1), 0),
    processes: tree.length,
  };
};

/**
 * The ids of the jobs the executor keeps state for on this node.
 *
 * @param {Paths} paths - The daemon's paths
 * @returns {Promise<string[]>} Job ids, none when the state directory is
 * missing
 */
const listJobIds = async paths => {
  let entries;
  try {
    entries = await readdir(stateDir(paths));
  } catch {
    return [];
  }

  return entries
    .filter(name => name.endsWith('.json'))
    .map(name => name.slice(0, -'.json'.length));
};

/**
 * A job whose agent was launched and is still running. The pid file is
 * written by the job (as the agent user, when isolated), so it is read
 * without following links, and only for the agent's pid when the executor knows
 * the wrapper itself.
 *
 * @param {Paths} paths - The daemon's paths
 * @param {string} id - The job
 * @returns {Promise<LiveJob | null>} Its summary and pids, or null when it is
 * not running
 */
const readLiveJob = async (paths, id) => {
  const state = await readJobSummary(paths, id);
  if (state?.phase !== 'launched') {
    return null;
  }

  /** @type {PidInfo | null} */
  const pid = await readJsonFile(paths.job(id).pidfile, {
    maxBytes: PID_MAX_BYTES,
  });
  if (!pid || !Number.isInteger(pid.pid)) {
    return null;
  }

  const wrapper = state.wrapper ?? pid;
  const alive = await isProcessAlive(wrapper.pid, wrapper.startTime);

  return alive ? { id, state, pid: { ...pid, pid: wrapper.pid } } : null;
};

/**
 * Lists the host's processes once, and only when first asked.
 *
 * @returns {() => Promise<ProcStat[]>} Returns every process
 */
const lazyProcessList = () => {
  /** @type {ProcStat[] | null} */
  let listed = null;

  return async () => {
    if (listed === null) {
      listed = await listProcesses();
    }

    return listed;
  };
};

/**
 * One job's sample, from its cgroup when it has one, else its process tree.
 *
 * @param {LiveJob} job - The running job
 * @param {SampleDeps} deps - Process list, CPU rates and disk sizes
 * @returns {Promise<ProcessSample>} The job's sample
 */
const sampleJob = async ({ id, state, pid }, { processes, rates, disks }) => {
  const diskBytes = await disks.size(id, state.worktree);
  const confined =
    state.launcher === 'systemd' || state.launcher === 'isolated';
  let cgroup = null;
  if (confined) {
    cgroup = await cgroupUsage(pid.pid);
  }

  if (cgroup) {
    return {
      id,
      cpuPct: rates.rate(id, cgroup.cpuUsec),
      rssBytes: cgroup.memoryBytes,
      diskBytes,
      processes: 0,
      tasks: cgroup.tasks,
      tasksMax: cgroup.tasksMax,
      memoryMax: cgroup.memoryMax,
      source: 'cgroup',
    };
  }

  const roots = [pid.pid, pid.agentPid].filter(value =>
    Number.isInteger(value)
  );
  const listed = await processes();
  const usage = await treeUsage(listed, /** @type {number[]} */ (roots));
  return {
    id,
    cpuPct: rates.rate(id, usage.cpuUsec),
    rssBytes: usage.rssBytes,
    diskBytes,
    tasks: usage.tasks,
    processes: usage.processes,
    source: 'proc',
  };
};

/**
 * The orchestrator pane's sample.
 *
 * @param {number} pid - The pane's process
 * @param {SampleDeps} deps - Process list and CPU rates
 * @returns {Promise<ProcessSample | null>} Its sample, or null when the pane
 * has no processes
 */
const sampleOrchestrator = async (pid, { processes, rates }) => {
  const listed = await processes();
  const usage = await treeUsage(listed, [pid]);
  if (usage.processes === 0) {
    return null;
  }

  return {
    id: ORCHESTRATOR_ID,
    cpuPct: rates.rate(ORCHESTRATOR_ID, usage.cpuUsec),
    rssBytes: usage.rssBytes,
    diskBytes: null,
    processes: usage.processes,
    source: 'proc',
  };
};

/**
 * Samples CPU and memory of the jobs this node runs (from the executor's own
 * state files, so it works in every cluster mode) and of the orchestrator's
 * tmux pane. Jobs under systemd are read from their cgroup; detached jobs from
 * their /proc process tree.
 *
 * @param {ProcessSamplerOptions} options - Paths, disk interval and clock
 * @returns {ProcessSampler} The sampler
 */
export const createProcessSampler = ({
  paths,
  diskEveryMs = DISK_EVERY_MS,
  now = Date.now,
}) => {
  const rates = createCpuRates(now);
  const disks = createDiskSizes(now, diskEveryMs);

  return {
    /**
     * Samples every running job and, when its pid is given, the orchestrator.
     *
     * @param {{ orchestratorPid?: number | null }} [extra] - The orchestrator
     * pane's pid
     * @returns {Promise<ProcessSnapshot>} The samples
     */
    async sample(extra = {}) {
      const supported = await procSupported();
      if (!supported) {
        return { jobs: [], orchestrator: null };
      }
      const deps = { processes: lazyProcessList(), rates, disks };
      /** @type {ProcessSample[]} */
      const jobs = [];
      const ids = await listJobIds(paths);
      for (const id of ids) {
        const job = await readLiveJob(paths, id);
        if (job) {
          const sample = await sampleJob(job, deps);
          jobs.push(sample);
        }
      }

      const active = new Set(jobs.map(job => job.id));
      rates.keep(active);
      disks.keep(active);

      if (!extra.orchestratorPid) {
        rates.forget(ORCHESTRATOR_ID);

        return { jobs, orchestrator: null };
      }

      const orchestrator = await sampleOrchestrator(
        extra.orchestratorPid,
        deps
      );

      return { jobs, orchestrator };
    },
  };
};
