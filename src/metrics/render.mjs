import { VERSION } from '#core/version.mjs';

import { createRegistry } from './prometheus.mjs';

/** @import { ModuleContext } from '#src/types.d.ts' */
/**
 * @import {
 *   EventLoopDelay,
 *   HostStats,
 *   LiveMetrics,
 *   ProcessSnapshot,
 *   Registry,
 * } from './types.d.ts'
 */

const LOAD_PERIODS = Object.freeze(['1m', '5m', '15m']);

/**
 * Build info, jobs by state and every cluster node's heartbeat.
 *
 * @param {Registry} registry - The registry to fill
 * @param {ModuleContext} ctx - The module context
 * @returns {Promise<void>}
 */
const addClusterMetrics = async (registry, ctx) => {
  registry
    .family('vespiary_info', 'Vespiary build and node')
    .set(1, { version: VERSION, node: ctx.nodeId });

  const counts = await ctx.services.jobs.counts();
  const jobs = registry.family('vespiary_jobs', 'Jobs by state');
  for (const [state, value] of Object.entries(counts)) {
    jobs.set(value, { state });
  }

  const nodes = await ctx.services.nodes.list();
  const lastSeen = registry.family(
    'vespiary_node_last_seen_seconds',
    'Last heartbeat of each cluster node'
  );
  const draining = registry.family(
    'vespiary_node_draining',
    '1 when the node takes no new jobs'
  );
  for (const info of nodes) {
    lastSeen.set(info.lastSeenAt / 1000, {
      node: info.id,
      name: info.name,
      role: info.role,
    });
    draining.set(info.draining ? 1 : 0, { node: info.id });
  }
};

/**
 * This node's filesystems and network interfaces.
 *
 * @param {Registry} registry - The registry to fill
 * @param {string} node - This node's id
 * @param {HostStats} host - The latest host reading
 */
const addDeviceMetrics = (registry, node, host) => {
  const diskSize = registry.family(
    'vespiary_node_disk_size_bytes',
    'Filesystem size'
  );
  const diskUsed = registry.family(
    'vespiary_node_disk_used_bytes',
    'Filesystem bytes used'
  );
  for (const disk of host.disks) {
    diskSize.set(disk.size, { node, mount: disk.mount });
    diskUsed.set(disk.used, { node, mount: disk.mount });
  }

  registry
    .family('vespiary_node_temperature_celsius', 'CPU temperature')
    .set(host.temperature.main, { node });
  const rx = registry.family(
    'vespiary_node_network_receive_bytes_per_second',
    'Network receive rate'
  );
  const tx = registry.family(
    'vespiary_node_network_transmit_bytes_per_second',
    'Network transmit rate'
  );
  for (const entry of host.network) {
    rx.set(entry.rxPerSec, { node, iface: entry.iface });
    tx.set(entry.txPerSec, { node, iface: entry.iface });
  }
};

/**
 * This node's CPU, load, memory, disks, temperature and network.
 *
 * @param {Registry} registry - The registry to fill
 * @param {string} node - This node's id
 * @param {HostStats} host - The latest host reading
 */
const addHostMetrics = (registry, node, host) => {
  registry
    .family('vespiary_node_cpu_percent', 'Host CPU use')
    .set(host.cpu.pct, { node });
  registry
    .family('vespiary_node_cpu_cores', 'Logical CPUs')
    .set(host.cpu.cores, { node });
  const load = registry.family('vespiary_node_load', 'Load average');
  for (const [index, period] of LOAD_PERIODS.entries()) {
    load.set(host.load[index], { node, period });
  }

  registry
    .family('vespiary_node_memory_total_bytes', 'Physical memory')
    .set(host.memory.total, { node });
  registry
    .family(
      'vespiary_node_memory_used_bytes',
      'Memory in use (total minus available)'
    )
    .set(host.memory.used, { node });
  registry
    .family('vespiary_node_swap_used_bytes', 'Swap in use')
    .set(host.memory.swapUsed, { node });
  addDeviceMetrics(registry, node, host);
};

/**
 * How late this daemon's event loop ran over the last sample.
 *
 * @param {Registry} registry - The registry to fill
 * @param {string} node - This node's id
 * @param {EventLoopDelay} delay - The latest reading
 */
const addEventLoopMetrics = (registry, node, delay) => {
  const late = registry.family(
    'vespiary_event_loop_delay_seconds',
    'How late timers and requests of the daemon were served'
  );
  late.set(delay.p50 / 1000, { node, quantile: '0.5' });
  late.set(delay.p99 / 1000, { node, quantile: '0.99' });
  late.set(delay.max / 1000, { node, quantile: '1' });
  registry
    .family(
      'vespiary_daemon_cpu_wait_percent',
      'Share of the time the daemon had work but no CPU'
    )
    .set(delay.cpuWaitPct, { node });
};

/**
 * CPU, memory and worktree size of the running jobs and the orchestrator.
 *
 * @param {Registry} registry - The registry to fill
 * @param {string} node - This node's id
 * @param {ProcessSnapshot} processes - The latest process sample
 */
const addProcessMetrics = (registry, node, processes) => {
  registry
    .family('vespiary_node_running_jobs', 'Jobs whose agent runs on this node')
    .set(processes.jobs.length, { node });
  const jobCpu = registry.family(
    'vespiary_job_cpu_percent',
    "CPU use of a running job's processes"
  );
  const jobRss = registry.family(
    'vespiary_job_memory_bytes',
    "Resident memory of a running job's processes"
  );
  const jobDisk = registry.family(
    'vespiary_job_worktree_bytes',
    "Disk used by a running job's worktree"
  );
  for (const job of processes.jobs) {
    jobCpu.set(job.cpuPct, { node, job: job.id });
    jobRss.set(job.rssBytes, { node, job: job.id });
    jobDisk.set(job.diskBytes, { node, job: job.id });
  }

  const { orchestrator } = processes;
  if (!orchestrator) {
    return;
  }

  registry
    .family('vespiary_orchestrator_cpu_percent', 'Orchestrator CPU use')
    .set(orchestrator.cpuPct, { node });
  registry
    .family(
      'vespiary_orchestrator_memory_bytes',
      'Orchestrator resident memory'
    )
    .set(orchestrator.rssBytes, { node });
};

/**
 * Token and cost totals per provider, pending approvals and open requests.
 *
 * @param {Registry} registry - The registry to fill
 * @param {ModuleContext} ctx - The module context
 * @returns {Promise<void>}
 */
const addWorkMetrics = async (registry, ctx) => {
  const usage = await ctx.services.usage.summary({ by: 'provider' });
  const tokens = registry.family(
    'vespiary_usage_tokens_total',
    'Tokens used, by provider and kind',
    'counter'
  );
  const cost = registry.family(
    'vespiary_usage_cost_usd_total',
    'Reported cost in USD, by provider',
    'counter'
  );
  for (const row of usage) {
    const provider = row.key ?? 'unknown';
    tokens.set(row.inputTokens, { provider, kind: 'input' });
    tokens.set(row.outputTokens, { provider, kind: 'output' });
    tokens.set(row.cacheReadTokens, { provider, kind: 'cache_read' });
    tokens.set(row.cacheWriteTokens, { provider, kind: 'cache_write' });
    tokens.set(row.reasoningTokens, { provider, kind: 'reasoning' });
    cost.set(row.costUsd, { provider });
  }

  const pending = await ctx.services.approvals.countPending();
  registry
    .family('vespiary_approvals_pending', 'Approvals waiting for a decision')
    .set(pending);
  const open = await ctx.services.requests.countOpen();
  registry
    .family('vespiary_requests_open', 'Open requests to the humans')
    .set(open);
};

/**
 * What the store's read cache holds and did, when the store keeps reads.
 *
 * @param {Registry} registry - The registry to fill
 * @param {ModuleContext} ctx - The module context
 * @returns {void}
 */
const addCacheMetrics = (registry, ctx) => {
  const cache = ctx.services.health.cache();

  if (!cache) {
    return;
  }

  const node = ctx.nodeId;
  const reads = registry.family(
    'vespiary_store_cache_reads_total',
    "A page's reads by how the read cache answered them",
    'counter'
  );
  reads.set(cache.hits, { node, result: 'hit' });
  reads.set(cache.misses, { node, result: 'miss' });
  reads.set(cache.skipped, { node, result: 'never_kept' });
  reads.set(cache.unconfirmed, { node, result: 'unconfirmed' });
  registry
    .family('vespiary_store_cache_entries', 'Results the read cache holds')
    .set(cache.entries, { node });
  registry
    .family('vespiary_store_cache_bytes', 'About what they take')
    .set(cache.bytes, { node });
  registry
    .family(
      'vespiary_store_cache_off',
      '1 while the read cache is off because others use the database'
    )
    .set(cache.off ? 1 : 0, { node });
};

/**
 * Renders every metric in the Prometheus text format.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {Pick<LiveMetrics, 'host'> & Partial<Pick<LiveMetrics, 'eventLoop'>> & { processes: ProcessSnapshot }} live
 * - The latest host, event loop and process readings
 * @returns {Promise<string>} The exposition text
 */
export const renderMetrics = async (ctx, live) => {
  const registry = createRegistry();
  await addClusterMetrics(registry, ctx);

  if (live.host) {
    addHostMetrics(registry, ctx.nodeId, live.host);
  }

  if (live.eventLoop) {
    addEventLoopMetrics(registry, ctx.nodeId, live.eventLoop);
  }

  addProcessMetrics(registry, ctx.nodeId, live.processes);
  addCacheMetrics(registry, ctx);
  await addWorkMetrics(registry, ctx);

  return registry.render();
};
