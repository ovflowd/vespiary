import { poolReading } from '#cluster/pool-reading.mjs';
import { getSamples } from '#cluster/queue.mjs';
import { waitingForMemory } from '#executor/limits.mjs';
import { limitsReport } from '#executor/node-limits.mjs';
import { liveCapacity } from '#executor/pool/index.mjs';

import { LOOP_ALERT_EVERY_MS } from './constants.mjs';
import { createEventLoopMonitor, loopDelays } from './event-loop.mjs';
import { collectHostStats, diskFor } from './host.mjs';
import { createProcessSampler } from './processes.mjs';
import { tmuxPanePid } from './tmux.mjs';

/** @import { Logger } from 'pino' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/**
 * @import {
 *   EventLoopDelay,
 *   EventLoopMonitor,
 *   HostStats,
 *   LiveMetrics,
 *   MetricsOptions,
 *   ProcessSampler,
 *   ProcessSnapshot,
 * } from './types.d.ts'
 */

const capacityNamespace = 'metrics.overcommitted';
const eventLoopNamespace = 'metrics.event-loop';
/** When each node last raised the alert. */
const eventLoopAlertNamespace = 'metrics.event-loop.alerted';

/**
 * Appends an alert when a condition of this node starts, and another when it
 * ends. The store remembers it, so a restart repeats neither.
 *
 * @param {ModuleContext} ctx - Local node
 * @param {string} namespace - Where the condition is remembered
 * @param {boolean} high - Whether it holds now
 * @param {Record<string, unknown>} data - The alert
 * @returns {Promise<boolean>} Whether it alerted
 */
const alertOnChange = async (ctx, namespace, high, data) => {
  const { kv } = ctx.services;
  return kv.transaction(async () => {
    const changed = await kv.compareAndSet(
      namespace,
      ctx.nodeId,
      high ? undefined : true,
      high ? true : undefined
    );
    if (!changed) {
      return false;
    }
    await ctx.services.eventsLog.append('alert', {
      subject: { kind: 'node', id: ctx.nodeId },
      data: {
        level: high ? 'warn' : 'info',
        subjectTitle: ctx.config.cluster.nodeName,
        ...data,
      },
    });
    return true;
  });
};

/** Emit only when the configured pool crosses the physical RAM limit.
 * @param {ModuleContext} ctx - Local node
 * @param {{requested:number,hostTotal:number}} capacity - Pool reading */
export async function checkCapacity(ctx, { requested, hostTotal }) {
  const high = requested > hostTotal;
  await alertOnChange(ctx, capacityNamespace, high, {
    kind: high ? 'capacity.memory' : 'capacity.normal',
    text: high
      ? 'Configured memory pool exceeds host RAM'
      : 'Memory pool fits in host RAM again',
    details: { requested, hostTotal },
  });
}

/**
 * Alerts once the daemon has answered late for minutes, with the cause, and
 * again when it is back to normal. One that keeps coming and going stays quiet
 * for hours after its last alert.
 *
 * @param {ModuleContext} ctx - Local node
 * @param {EventLoopDelay} delay - The latest reading
 * @returns {Promise<void>}
 */
export const checkEventLoop = async (ctx, { cause, steady, p99, max }) => {
  const high = cause !== null;
  if (!high && !steady) {
    return;
  }
  const { kv } = ctx.services;
  const now = ctx.clock.now();
  if (high) {
    const last = await kv.get(eventLoopAlertNamespace, ctx.nodeId);
    if (last !== undefined && now - last < LOOP_ALERT_EVERY_MS) {
      return;
    }
  }
  const title = high
    ? 'Vespiary is slow to respond'
    : 'Vespiary responds normally again';
  const alerted = await alertOnChange(ctx, eventLoopNamespace, high, {
    kind: high ? 'daemon.slow' : 'daemon.normal',
    alertTitle: title,
    text: high ? `${title}. ${cause}` : title,
    ...(high && {
      details: {
        message: `${cause} Requests waited up to ${max} ms, and 1 in 100 at least ${p99} ms.`,
      },
    }),
  });
  if (high && alerted) {
    await kv.set(eventLoopAlertNamespace, ctx.nodeId, now);
  }
};

/**
 * Reports a host reading in this node's heartbeat and records it as a node
 * sample.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {Logger} log - The metrics logger
 * @param {Pick<LiveMetrics, 'eventLoop'> & { host: HostStats }} reading - The
 * host, and how late the event loop ran
 * @returns {Promise<void>}
 */
const recordHost = async (ctx, log, { host, eventLoop }) => {
  const dataDisk = diskFor(host.disks, ctx.paths.home);
  try {
    const capacity = liveCapacity.get(ctx.services);
    const nodeLimits = await limitsReport(ctx).catch(error => {
      log.debug({ err: error }, 'limits not reported');
    });
    await ctx.services.nodes.heartbeat(ctx.nodeId, {
      stats: {
        ...host,
        dataDisk,
        eventLoop,
        nodeLimits,
        pool: poolReading.safeParse(capacity).data,
        memoryWarning:
          capacity && capacity.requested > capacity.hostTotal
            ? 'The configured memory pool exceeds host RAM.'
            : null,
        waitingForMemory: waitingForMemory.has(ctx.services),
      },
    });
    if (capacity) {
      await checkCapacity(ctx, capacity);
    }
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
        heldByMemoryLimit: memory?.held ?? false,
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
 * @returns {{ live: LiveMetrics, eventLoop: EventLoopMonitor, tick: (ctx: ModuleContext) => Promise<void> }}
 * The latest readings, the monitor to start and the sampling step
 */
export const createMetricsSampler = options => {
  const eventLoop = options.eventLoop ?? createEventLoopMonitor();
  const orchestratorPid = options.orchestratorPid ?? tmuxPanePid;
  /** @type {WeakMap<ModuleContext, ProcessSampler>} */
  const samplers = new WeakMap();
  /** @type {LiveMetrics} */
  const live = {
    eventLoop: null,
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
    eventLoop,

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
        live.eventLoop = await eventLoop.sample();
        if (live.eventLoop) {
          const { p50, p99, max } = live.eventLoop;
          loopDelays.set(ctx.services, { p50, p99, max });
          await checkEventLoop(ctx, live.eventLoop);
        }
      } catch (error) {
        log.warn({ err: error }, 'event loop sample failed');
      }

      try {
        live.host = await collect();
        await recordHost(ctx, log, {
          host: live.host,
          eventLoop: live.eventLoop,
        });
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
