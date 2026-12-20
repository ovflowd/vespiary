import { getSamples } from '#cluster/queue.mjs';
import { waitingForMemory } from '#executor/limits.mjs';
import { liveCapacity } from '#executor/pool.mjs';

import { collectHostStats, diskFor } from './host.mjs';
import { createProcessSampler } from './processes.mjs';
import { tmuxPanePid } from './tmux.mjs';

/** @import { Logger } from 'pino' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/**
 * @import {
 *   HostStats,
 *   LiveMetrics,
 *   MetricsOptions,
 *   ProcessSampler,
 *   ProcessSnapshot,
 * } from './types.d.ts'
 */

/**
 * Reports a host reading in this node's heartbeat and records it as a node
 * sample.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {Logger} log - The metrics logger
 * @param {HostStats} host - The reading
 * @returns {Promise<void>}
 */
const recordHost = async (ctx, log, host) => {
  const dataDisk = diskFor(host.disks, ctx.paths.home);
  try {
    const capacity = liveCapacity.get(ctx.services);
    await ctx.services.nodes.heartbeat(ctx.nodeId, {
      stats: {
        ...host,
        dataDisk,
        memoryWarning:
          capacity && capacity.requested > capacity.hostTotal
            ? 'The configured memory pool exceeds host RAM.'
            : null,
        waitingForMemory: waitingForMemory.has(ctx.services),
      },
    });
  } catch (error) {
    log.debug({ err: error }, 'node row not updated');
  }

  await getSamples(ctx).record({
    subjectKind: 'node',
    subjectId: ctx.nodeId,
    cpuPct: host.cpu.pct,
    rssBytes: host.memory.used,
    diskBytes: dataDisk?.used ?? null,
    data: {
      load: host.load,
      memoryTotal: host.memory.total,
      temperature: host.temperature.main,
    },
  });
};

/**
 * Records the samples of the running jobs and the orchestrator pane.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {ProcessSnapshot} result - The process samples
 * @returns {Promise<void>}
 */
const recordProcesses = async (ctx, result) => {
  const samples = getSamples(ctx);
  const pool = liveCapacity.get(ctx.services);
  for (const job of result.jobs) {
    const memory = pool?.jobs.find(item => item.id === job.id);
    await samples.record({
      subjectKind: 'job',
      subjectId: job.id,
      cpuPct: job.cpuPct,
      rssBytes: job.rssBytes,
      diskBytes: job.diskBytes,
      data: {
        processes: job.processes,
        source: job.source,
        tasks: job.tasks,
        tasksMax: job.tasksMax,
        memoryMax: job.memoryMax,
        memoryPeak: memory?.peak ?? null,
        memoryEstimate: memory?.estimate ?? null,
        pausedForMemory: memory?.paused ?? false,
      },
    });
  }

  if (result.orchestrator) {
    await samples.record({
      subjectKind: 'orchestrator',
      subjectId: ctx.nodeId,
      cpuPct: result.orchestrator.cpuPct,
      rssBytes: result.orchestrator.rssBytes,
      data: { processes: result.orchestrator.processes },
    });
  }
};

/**
 * Takes host and process samples and keeps the latest of each for the API.
 * A failed host or process sample keeps the previous reading.
 *
 * @param {MetricsOptions} options - Injected collectors and the disk interval
 * @returns {{ live: LiveMetrics, tick: (ctx: ModuleContext) => Promise<void> }}
 * The latest readings and the sampling step
 */
export const createMetricsSampler = options => {
  const orchestratorPid = options.orchestratorPid ?? tmuxPanePid;
  /** @type {WeakMap<ModuleContext, ProcessSampler>} */
  const samplers = new WeakMap();
  /** @type {LiveMetrics} */
  const live = {
    host: null,
    processes: { at: 0, jobs: [], orchestrator: null },
  };

  /**
   * The process sampler of a context, which keeps CPU readings between ticks.
   *
   * @param {ModuleContext} ctx - The module context
   * @returns {ProcessSampler} The sampler
   */
  const samplerFor = ctx => {
    const sampler =
      samplers.get(ctx) ??
      createProcessSampler({
        paths: ctx.paths,
        diskEveryMs: options.diskEveryMs,
        /**
         * Reads the module clock, which tests can drive.
         *
         * @returns {number} The current time
         */
        now: () => ctx.clock.now(),
      });
    samplers.set(ctx, sampler);

    return sampler;
  };

  return {
    live,

    /**
     * Takes one host and one process sample.
     *
     * @param {ModuleContext} ctx - The module context
     */
    async tick(ctx) {
      const log = ctx.log.child({ component: 'metrics' });
      const sampler = samplerFor(ctx);
      const collect =
        options.collect ?? (() => collectHostStats(undefined, ctx.clock));
      try {
        live.host = await collect();
        await recordHost(ctx, log, live.host);
      } catch (error) {
        log.warn({ err: error }, 'host sample failed');
      }

      try {
        const pid = await orchestratorPid();
        const result = await sampler.sample({ orchestratorPid: pid });
        live.processes = { at: ctx.clock.now(), ...result };
        await recordProcesses(ctx, result);
      } catch (error) {
        log.warn({ err: error }, 'process sample failed');
      }
    },
  };
};
