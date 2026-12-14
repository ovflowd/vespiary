import { READ_ROLES, isLoopback, requireRead } from "../api/auth/guard.js";
import { getSamples } from "../cluster/queue.js";
import { unauthenticated } from "../core/errors.js";
import { every } from "../core/schedule.js";
import { VERSION } from "../core/version.js";
import { createTmuxRunner, TMUX_SESSION } from "../orchestrator/tmux.js";
import { collectHostStats, diskFor } from "./host.js";
import { createProcessSampler } from "./processes.js";
import { PROMETHEUS_CONTENT_TYPE, createRegistry } from "./prometheus.js";

/** @import { FastifyRequest } from 'fastify' */
/** @import { ModuleContext } from '../modules.js' */
/** @import { HostStats } from './host.js' */
/** @import { ProcessSample } from './processes.js' */

const DAY_MS = 86_400_000;

/**
 * @typedef {object} MetricsOptions
 * @property {number} [sampleMs]           host and process sampling interval
 * @property {number} [diskEveryMs]        worktree disk usage interval
 * @property {() => Promise<HostStats>} [collect]
 * @property {() => Promise<number | null>} [orchestratorPid]
 */

/**
 * The orchestrator's tmux pane process, when the session runs on this node. Uses the orchestrator's own tmux runner:
 * the same socket and environment (TMUX_TMPDIR) find the same server.
 * @param {(args: string[]) => Promise<string>} [tmux]
 * @returns {Promise<number | null>}
 */
export async function tmuxPanePid(tmux = createTmuxRunner()) {
  let stdout;
  try {
    stdout = await tmux(["list-panes", "-t", TMUX_SESSION, "-F", "#{pane_pid}"]);
  } catch {
    return null;
  }
  const pid = Number(stdout.trim().split("\n")[0]);
  return Number.isInteger(pid) && pid > 0 ? pid : null;
}

const LOOPBACK_HOST = /^(?:localhost|127(?:\.\d{1,3}){3}|\[::1\])(?::\d+)?$/i;
const FORWARDING_HEADERS = ["x-forwarded-for", "forwarded", "x-real-ip"];

/**
 * `/metrics` without a token: over the unix socket, or from loopback when nothing says the request was relayed. A
 * reverse proxy on the same host connects from loopback too, so a trusted proxy, a forwarding header or a public Host
 * name means the caller may be anywhere.
 * @param {FastifyRequest & { isSocket?: boolean }} request
 * @param {boolean | string | string[]} trustProxy
 */
export function anonymousMetricsAllowed(request, trustProxy) {
  if (request.isSocket) return true;
  if (trustProxy !== false || !isLoopback(request.socket.remoteAddress)) return false;
  if (FORWARDING_HEADERS.some((name) => request.headers[name] !== undefined)) return false;
  return LOOPBACK_HOST.test(request.headers.host ?? "");
}

/**
 * Host stats every 10 s into `nodes.stats` and `samples`, per-job and orchestrator CPU/RSS, `GET /metrics` in the
 * Prometheus text format, and `GET /api/v1/metrics/overview` for the dashboard and `vespiary metrics`.
 * @param {MetricsOptions} [options]
 * @returns {import('../modules.js').Module}
 */
export function createModule(options = {}) {
  const sampleMs = options.sampleMs ?? 10_000;
  /** @param {ModuleContext} ctx */
  const collect = (ctx) => (options.collect ? options.collect() : collectHostStats(undefined, ctx.clock));
  const orchestratorPid = options.orchestratorPid ?? tmuxPanePid;
  /** @type {NodeJS.Timeout | null} */
  let timer = null;
  /** @type {Promise<void> | null} */
  let running = null;
  /** @type {HostStats | null} */
  let host = null;
  /** @type {{ at: number, jobs: ProcessSample[], orchestrator: ProcessSample | null }} */
  let processes = { at: 0, jobs: [], orchestrator: null };

  /** @type {WeakMap<ModuleContext, ReturnType<typeof createProcessSampler>>} */
  const samplers = new WeakMap();

  /** @param {ModuleContext} ctx */
  const tick = async (ctx) => {
    const log = ctx.log.child({ component: "metrics" });
    const sampler =
      samplers.get(ctx) ??
      createProcessSampler({ paths: ctx.paths, diskEveryMs: options.diskEveryMs, now: () => ctx.clock.now() });
    samplers.set(ctx, sampler);
    const samples = getSamples(ctx);
    try {
      host = await collect(ctx);
      const dataDisk = diskFor(host.disks, ctx.paths.home);
      await ctx.services.nodes.heartbeat(ctx.nodeId, { stats: { ...host, dataDisk } }).catch((error) => {
        log.debug({ err: error }, "node row not updated");
      });
      await samples.record({
        subjectKind: "node",
        subjectId: ctx.nodeId,
        cpuPct: host.cpu.pct,
        rssBytes: host.memory.used,
        diskBytes: dataDisk?.used ?? null,
        data: { load: host.load, memoryTotal: host.memory.total, temperature: host.temperature.main },
      });
    } catch (error) {
      log.warn({ err: error }, "host sample failed");
    }
    try {
      const pid = await orchestratorPid();
      const result = await sampler.sample({ orchestratorPid: pid });
      processes = { at: ctx.clock.now(), ...result };
      for (const job of result.jobs) {
        await samples.record({
          subjectKind: "job",
          subjectId: job.id,
          cpuPct: job.cpuPct,
          rssBytes: job.rssBytes,
          diskBytes: job.diskBytes,
          data: { processes: job.processes, source: job.source },
        });
      }
      if (result.orchestrator) {
        await samples.record({
          subjectKind: "orchestrator",
          subjectId: ctx.nodeId,
          cpuPct: result.orchestrator.cpuPct,
          rssBytes: result.orchestrator.rssBytes,
          data: { processes: result.orchestrator.processes },
        });
      }
    } catch (error) {
      log.warn({ err: error }, "process sample failed");
    }
  };

  return {
    name: "metrics",

    async start(ctx) {
      if (timer) return;
      running = tick(ctx);
      await running;
      running = null;
      timer = every(
        sampleMs,
        () => {
          running = tick(ctx).finally(() => {
            running = null;
          });
          return running;
        },
        (error) => ctx.log.warn({ err: error, component: "metrics" }, "metrics tick failed"),
      );
    },

    async stop() {
      if (timer) clearInterval(timer);
      timer = null;
      await running;
    },

    async routes(app, ctx) {
      app.get("/metrics/overview", { preHandler: requireRead() }, async () => {
        const now = ctx.clock.now();
        const counts = await ctx.services.jobs.counts();
        const today = await ctx.services.usage.summary({ by: "provider", since: now - DAY_MS });
        const week = await ctx.services.usage.summary({ by: "provider", since: now - 7 * DAY_MS });
        const month = await ctx.services.usage.summary({ by: "provider", since: now - 30 * DAY_MS });
        const approvalsPending = await ctx.services.approvals.countPending();
        const requestsOpen = await ctx.services.requests.countOpen();
        return {
          nodeId: ctx.nodeId,
          host,
          processes,
          jobs: counts,
          usage: { day: today, week, month },
          approvalsPending,
          requestsOpen,
        };
      });
    },

    async rootRoutes(app, ctx) {
      app.get("/metrics", async (request, reply) => {
        const auth = request.auth;
        // Loopback is open to every process on this host, the agents included (they leave out their token): a token
        // whose role cannot read gets what no token gets, not less.
        const readable = auth ? /** @type {readonly string[]} */ (READ_ROLES).includes(auth.role) : false;
        const allowed = readable || anonymousMetricsAllowed(request, ctx.config.listen.trustProxy);
        if (!allowed) throw unauthenticated("a read token is needed for /metrics, except directly from this host");
        const text = await renderMetrics(ctx, { host, processes });
        reply.type(PROMETHEUS_CONTENT_TYPE);
        return text;
      });
    },
  };
}

/**
 * @param {ModuleContext} ctx
 * @param {{ host: HostStats | null, processes: { jobs: ProcessSample[], orchestrator: ProcessSample | null } }} live
 */
export async function renderMetrics(ctx, live) {
  const registry = createRegistry();
  const node = ctx.nodeId;
  registry.family("vespiary_info", "Vespiary build and node").set(1, { version: VERSION, node });

  const counts = await ctx.services.jobs.counts();
  const jobs = registry.family("vespiary_jobs", "Jobs by state");
  for (const [state, value] of Object.entries(counts)) jobs.set(value, { state });

  const nodes = await ctx.services.nodes.list();
  const lastSeen = registry.family("vespiary_node_last_seen_seconds", "Last heartbeat of each cluster node");
  const draining = registry.family("vespiary_node_draining", "1 when the node takes no new jobs");
  for (const info of nodes) {
    lastSeen.set(info.lastSeenAt / 1000, { node: info.id, name: info.name, role: info.role });
    draining.set(info.draining ? 1 : 0, { node: info.id });
  }

  const { host } = live;
  if (host) {
    registry.family("vespiary_node_cpu_percent", "Host CPU use").set(host.cpu.pct, { node });
    registry.family("vespiary_node_cpu_cores", "Logical CPUs").set(host.cpu.cores, { node });
    const load = registry.family("vespiary_node_load", "Load average");
    for (const [index, period] of ["1m", "5m", "15m"].entries()) load.set(host.load[index], { node, period });
    registry.family("vespiary_node_memory_total_bytes", "Physical memory").set(host.memory.total, { node });
    registry.family("vespiary_node_memory_used_bytes", "Memory in use (total minus available)").set(host.memory.used, {
      node,
    });
    registry.family("vespiary_node_swap_used_bytes", "Swap in use").set(host.memory.swapUsed, { node });
    const diskSize = registry.family("vespiary_node_disk_size_bytes", "Filesystem size");
    const diskUsed = registry.family("vespiary_node_disk_used_bytes", "Filesystem bytes used");
    for (const disk of host.disks) {
      diskSize.set(disk.size, { node, mount: disk.mount });
      diskUsed.set(disk.used, { node, mount: disk.mount });
    }
    registry.family("vespiary_node_temperature_celsius", "CPU temperature").set(host.temperature.main, { node });
    const rx = registry.family("vespiary_node_network_receive_bytes_per_second", "Network receive rate");
    const tx = registry.family("vespiary_node_network_transmit_bytes_per_second", "Network transmit rate");
    for (const entry of host.network) {
      rx.set(entry.rxPerSec, { node, iface: entry.iface });
      tx.set(entry.txPerSec, { node, iface: entry.iface });
    }
  }

  registry.family("vespiary_node_running_jobs", "Jobs whose agent runs on this node").set(live.processes.jobs.length, {
    node,
  });
  const jobCpu = registry.family("vespiary_job_cpu_percent", "CPU use of a running job's processes");
  const jobRss = registry.family("vespiary_job_memory_bytes", "Resident memory of a running job's processes");
  const jobDisk = registry.family("vespiary_job_worktree_bytes", "Disk used by a running job's worktree");
  for (const job of live.processes.jobs) {
    jobCpu.set(job.cpuPct, { node, job: job.id });
    jobRss.set(job.rssBytes, { node, job: job.id });
    jobDisk.set(job.diskBytes, { node, job: job.id });
  }
  const orchestrator = live.processes.orchestrator;
  if (orchestrator) {
    registry.family("vespiary_orchestrator_cpu_percent", "Orchestrator CPU use").set(orchestrator.cpuPct, { node });
    registry.family("vespiary_orchestrator_memory_bytes", "Orchestrator resident memory").set(orchestrator.rssBytes, {
      node,
    });
  }

  const usage = await ctx.services.usage.summary({ by: "provider" });
  const tokens = registry.family("vespiary_usage_tokens_total", "Tokens used, by provider and kind", "counter");
  const cost = registry.family("vespiary_usage_cost_usd_total", "Reported cost in USD, by provider", "counter");
  for (const row of usage) {
    const provider = row.key ?? "unknown";
    tokens.set(row.inputTokens, { provider, kind: "input" });
    tokens.set(row.outputTokens, { provider, kind: "output" });
    tokens.set(row.cacheReadTokens, { provider, kind: "cache_read" });
    tokens.set(row.cacheWriteTokens, { provider, kind: "cache_write" });
    tokens.set(row.reasoningTokens, { provider, kind: "reasoning" });
    cost.set(row.costUsd, { provider });
  }
  const pending = await ctx.services.approvals.countPending();
  registry.family("vespiary_approvals_pending", "Approvals waiting for a decision").set(pending);
  const open = await ctx.services.requests.countOpen();
  registry.family("vespiary_requests_open", "Open requests to the humans").set(open);
  return registry.render();
}
