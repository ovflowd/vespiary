/** @import { Job } from '#services/models.d.ts' */

/** @import {createExecutorHarness} from '#test/executor.mjs' */
import { setTimeout as sleep } from 'node:timers/promises';

import { readJson } from '#core/fs.mjs';
import { jobActivity } from '#executor/job-activity.mjs';
import { STALL_SAMPLE_MS } from '#executor/stall.mjs';
import { createSourceRepo } from '#test/executor.mjs';
import { childProcPid } from '#test/proc.mjs';
import { waitUntil } from '#test/wait.mjs';

/** @import { JobActivity, PidInfo, ProcStat, TrackedJob } from '#executor/types.d.ts' */
/** @typedef {Awaited<ReturnType<typeof createExecutorHarness>>} Harness */

/**
 * A job that neither computes nor moves bytes, whatever this host is doing.
 * @returns {Promise<{ cpuUsec: number; ioBytes: number; }>}
 */
export const quiet = async () => ({ cpuUsec: 1, ioBytes: 1 });

/**
 * Queues a job whose agent prints its first lines and then waits.
 *
 * @param {Harness} h - The harness
 * @param {{ sleepMs?: number, maxAttempts: number, stallTimeoutMin: number, env?: Record<string, string> }} options
 * - How long the agent sleeps, the attempts, the swarm's limit and what else
 * the agent is told
 * @returns {Promise<Job>}
 */
export const enqueueSleeper = async (h, options) => {
  const source = await createSourceRepo();
  h.track(source);
  await h.agentEnv({
    FAKE_AGENT_SLEEP_MS: String(options.sleepMs ?? 0),
    ...options.env,
  });
  await h.services.settings.update('swarm', {
    stallTimeoutMin: options.stallTimeoutMin,
  });
  await h.services.projects.create({
    name: 'demo',
    sourceKind: 'path',
    source,
  });

  return h.services.queue.enqueue(
    {
      project: 'demo',
      title: 'Sleeper',
      prompt: 'x',
      provider: 'claude',
      maxAttempts: options.maxAttempts,
    },
    { by: 'test' }
  );
};

/**
 * The processes of a job's current attempt.
 *
 * @param {Harness} h - The harness
 * @param {string} jobId - The job
 * @param {number} [notPid] - The agent of an earlier attempt
 * @returns {Promise<PidInfo & { agentPid: number }>} Its wrapper and agent
 */
export const pidsOf = async (h, jobId, notPid) => {
  /** @type {PidInfo | null} */
  let info = null;
  await waitUntil(
    async () => {
      info = await readJson(h.paths.job(jobId).pidfile, null);
      const agent = info?.agentPid ?? 0;

      return agent > 0 && agent !== notPid;
    },
    { what: 'agent pid' }
  );

  return /** @type {PidInfo & { agentPid: number }} */ (
    /** @type {unknown} */ (info)
  );
};

/**
 * The agent of a job's current attempt.
 *
 * @param {Harness} h - The harness
 * @param {string} jobId - The job
 * @param {number} [notPid] - The agent of an earlier attempt
 * @returns {Promise<number>} Its pid
 */
export const agentOf = async (h, jobId, notPid) => {
  const info = await pidsOf(h, jobId, notPid);

  return info.agentPid;
};

/**
 * Lets time pass in looks of half a minute, each long enough in real time for
 * the lease to be renewed and the job to be looked at.
 *
 * @param {Harness} h - The harness
 * @param {number} looks - How many
 * @param {() => Promise<boolean>} [until] - Stops early once true
 */
export const pass = async (h, looks, until = async () => false) => {
  for (let look = 0; look < looks; look += 1) {
    await sleep(450);
    const done = await until();
    if (done) {
      return;
    }
    h.clock.advance(STALL_SAMPLE_MS);
  }
};

/**
 * Looks at the bytes the processes of a job really move, and tells them at the
 * rate they moved, for looks that are half a minute apart on the test's clock
 * and a moment in real time. Processor time is left out: this host's load is
 * not the job's.
 *
 * @returns {{ sample: (item: TrackedJob, processes: () => Promise<ProcStat[]>) => Promise<JobActivity>, looks: () => number }}
 * What an executor samples with, and how often it looked at bytes it could read
 */
export const realTraffic = () => {
  /** @type {WeakMap<TrackedJob, { at: number, real: number, told: number }>} */
  const seen = new WeakMap();
  let looks = 0;

  return {
    looks: () => looks,
    async sample(item, processes) {
      // The sampled tree and /proc/<pid>/io use the outer PID namespace.
      // In particular, exclude the wrapper's own repeated reads there.
      const wrapper = childProcPid(item.pid?.pid);
      if (!wrapper || !item.pid) {
        return { cpuUsec: 1, ioBytes: null };
      }
      const agentPid = childProcPid(item.pid.agentPid ?? undefined, wrapper);
      const pid = { ...item.pid, pid: wrapper, agentPid: agentPid ?? null };
      const { ioBytes } = await jobActivity({ ...item, pid }, processes);
      if (ioBytes === null) {
        return { cpuUsec: 1, ioBytes: null };
      }
      const at = performance.now();
      const last = seen.get(item);
      const told = last
        ? last.told + ((ioBytes - last.real) * STALL_SAMPLE_MS) / (at - last.at)
        : 0;
      seen.set(item, { at, real: ioBytes, told });
      looks += 1;

      return { cpuUsec: 1, ioBytes: told };
    },
  };
};
