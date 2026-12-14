import { api } from "./api.js";
import { ACTIVE_STATES } from "./constants.js";

/** @param {unknown} value */
const n = (value) => (typeof value === "number" && Number.isFinite(value) ? value : null);

/** @param {number | null} used @param {number | null} total */
const share = (used, total) => (used !== null && total ? (used / total) * 100 : null);

/**
 * Reads the host metrics a node reports in `nodes.stats` (HostStats from the metrics module, every 10 s, plus
 * `dataDisk`, the disk Vespiary's data lives on).
 * @param {Record<string, any> | null | undefined} stats
 */
export function nodeMetrics(stats) {
  const s = stats ?? {};

  const memUsed = n(s.memory?.used);
  const memTotal = n(s.memory?.total);
  const disk =
    s.dataDisk ?? (Array.isArray(s.disks) ? s.disks.find((/** @type {any} */ item) => item.mount === "/") : null);
  const diskUsed = n(disk?.used);
  const diskTotal = n(disk?.size);
  const load = Array.isArray(s.load) ? s.load.map(n) : [];
  return {
    at: n(s.at),
    cpuPct: n(s.cpu?.pct),
    cores: n(s.cpu?.cores),
    memUsed,
    memTotal,
    memPct: share(memUsed, memTotal),
    diskUsed,
    diskTotal,
    diskPct: share(diskUsed, diskTotal),
    diskMount: typeof disk?.mount === "string" ? disk.mount : null,
    load: /** @type {(number | null)[]} */ (load),
    tempC: n(s.temperature?.main) ?? n(s.temperature?.max),
    uptimeSec: n(s.uptimeSec),
  };
}

/**
 * Attaches to every node the jobs it holds (by `leaseNode`).
 * @template {{ id: string }} N
 * @template {{ leaseNode: string | null }} J
 * @param {N[]} nodes
 * @param {J[]} jobs
 * @returns {(N & { jobs: J[] })[]}
 */
export function withJobs(nodes, jobs) {
  const held = Map.groupBy(jobs, (job) => job.leaseNode);
  return nodes.map((node) => ({ ...node, jobs: held.get(node.id) ?? [] }));
}

/**
 * Every node with its health and leader flag from /cluster/status (derived from the lease row, so it reads the same
 * from any member, not only from the leader), plus the jobs it holds.
 * @param {AbortSignal} signal
 */
export async function loadCluster(signal) {
  const cluster = await api.get("/cluster/status", { signal });
  /** @type {any[]} */
  const jobs = [];
  for (const state of ACTIVE_STATES) {
    const page = await api.get(`/queue?state=${state}`, { signal });
    jobs.push(...page.jobs);
  }
  return { leader: cluster.leader, nodes: withJobs(/** @type {any[]} */ (cluster.nodes), jobs) };
}

/** Live events after which the cluster view is reloaded. */
export const CLUSTER_EVENTS = ["node.*", "leader.changed", "job.*"];
