import { api } from './api.mjs';
import { ACTIVE_STATES } from './constants.mjs';

/** @import { NodeMetrics } from '../types.d.ts' */

/**
 * A reported number, or null when the value is missing or not a finite number.
 *
 * @param {unknown} value - Any reported value
 * @returns {number | null} The number, or null
 */
const finite = value =>
  typeof value === 'number' && Number.isFinite(value) ? value : null;

/**
 * What share of a total is used.
 *
 * @param {number | null} used - The used amount
 * @param {number | null} total - The whole
 * @returns {number | null} 0..100, or null when either is unknown
 */
const share = (used, total) =>
  used !== null && total ? (used / total) * 100 : null;

/**
 * The disk Vespiary's data lives on: `dataDisk` when reported, else the root
 * mount.
 *
 * @param {Record<string, any>} stats - A node's `stats`
 * @returns {Record<string, any> | null | undefined} The disk entry, if any
 */
const dataDisk = stats =>
  stats.dataDisk ??
  (Array.isArray(stats.disks)
    ? stats.disks.find((/** @type {any} */ item) => item.mount === '/')
    : null);

/**
 * Reads the host metrics a node reports in `nodes.stats` (HostStats from the
 * metrics module, every 10 s, plus `dataDisk`, the disk Vespiary's data lives
 * on).
 *
 * @param {Record<string, any> | null | undefined} stats - A node's `stats`, as
 * /cluster/status returns it
 * @returns {NodeMetrics} Every metric, null where unknown
 */
export const nodeMetrics = stats => {
  const host = stats ?? {};
  const memUsed = finite(host.memory?.used);
  const memTotal = finite(host.memory?.total);
  const disk = dataDisk(host);
  const diskUsed = finite(disk?.used);
  const diskTotal = finite(disk?.size);
  const { p99, max } = host.eventLoop ?? {};

  return {
    at: finite(host.at),
    cpuPct: finite(host.cpu?.pct),
    cores: finite(host.cpu?.cores),
    memUsed,
    memTotal,
    memPct: share(memUsed, memTotal),
    diskUsed,
    diskTotal,
    diskPct: share(diskUsed, diskTotal),
    diskMount: typeof disk?.mount === 'string' ? disk.mount : null,
    load: Array.isArray(host.load) ? host.load.map(finite) : [],
    tempC: finite(host.temperature?.main) ?? finite(host.temperature?.max),
    uptimeSec: finite(host.uptimeSec),
    delayMs: finite(p99),
    delayMaxMs: finite(max),
  };
};

/**
 * Attaches to every node the jobs it holds (by `leaseNode`).
 *
 * @template {{ id: string }} N
 * @template {{ leaseNode: string | null }} J
 * @param {N[]} nodes - Cluster members
 * @param {J[]} jobs - Jobs, held or not
 * @returns {(N & { jobs: J[] })[]} The nodes, each with the jobs it holds
 */
export const withJobs = (nodes, jobs) => {
  const held = Map.groupBy(jobs, job => job.leaseNode);

  return nodes.map(node => ({ ...node, jobs: held.get(node.id) ?? [] }));
};

/**
 * Every node with its health and leader flag from /cluster/status (derived from
 * the lease row, so it reads the same from any member, not only from the
 * leader), plus the jobs it holds, and which node and mode serve the
 * dashboard.
 *
 * @param {AbortSignal} signal - Aborts the requests
 * @returns
 * {Promise<{ leader: any, nodes: any[], selfId: string, mode: string }>}
 * The leader, the nodes with their jobs, and the node answering
 */
export const loadCluster = async signal => {
  const cluster = await api.get('/cluster/status', { signal });
  /** @type {any[]} */
  const jobs = [];
  for (const state of ACTIVE_STATES) {
    let after = '';
    do {
      const page = await api.get(
        `/queue?view=summary&state=${state}${after ? `&after=${encodeURIComponent(after)}` : ''}`,
        { signal }
      );
      jobs.push(...page.jobs);
      after = page.next;
    } while (after && !signal.aborted);
  }

  return {
    leader: cluster.leader,
    nodes: withJobs(cluster.nodes, jobs),
    selfId: cluster.nodeId,
    mode: cluster.mode,
  };
};

/**
 * The runner slots part of a capacity's source, when slots take any.
 *
 * @param {any} capacity - The node's `jobCapacity`
 * @param {number | null} total - The number the slots come off
 * @returns {string} ` 2, less 1 runner slot`, or nothing
 */
const lessSlots = (capacity, total) => {
  if (capacity.runnerSlots === 0) {
    return '';
  }

  const plural = capacity.runnerSlots === 1 ? '' : 's';

  return ` ${total}, less ${capacity.runnerSlots} runner slot${plural}`;
};

/**
 * Where a node's job limit comes from: the setting to change.
 *
 * @param {any} capacity - The node's `jobCapacity`
 * @returns {string} e.g. `cluster.capacity` or `swarm.maxConcurrentJobs 3,
 * less 1 runner slot`
 */
const capacitySource = capacity => {
  if (capacity.source === 'capabilities') {
    return 'no agents capability';
  }

  return capacity.source === 'node'
    ? `cluster.capacity${lessSlots(capacity, capacity.node)}`
    : `swarm.maxConcurrentJobs${lessSlots(capacity, capacity.settings)}`;
};

/**
 * A node's job capacity as the Nodes page shows it: the limit it applies and
 * where it comes from, in the words of `vespiary nodes ls` and doctor
 * (`jobCapacityText` in `src/executor/capacity.mjs`, which the dashboard
 * cannot import; a test holds the two to the same text). A server too old to
 * report the limit gives only `cluster.capacity`.
 *
 * @param {{ capacity?: number | null, jobCapacity?: any }} node - The node
 * @returns {string} e.g. `2 (cluster.capacity)`, `0 (swarm.maxConcurrentJobs,
 * paused)` or `settings default`
 */
export const capacityLabel = node => {
  const capacity = node.jobCapacity;

  if (!capacity) {
    if (node.capacity === null || node.capacity === undefined) {
      return 'settings default';
    }

    return node.capacity === 0 ? '0, runs no jobs' : String(node.capacity);
  }

  if (capacity.limit === null) {
    return '? (its own swarm.maxConcurrentJobs)';
  }

  const paused =
    capacity.source === 'settings' && capacity.settings === 0 ? ', paused' : '';

  return `${capacity.limit} (${capacitySource(capacity)}${paused})`;
};

/** Upper ends a CPU sparkline snaps to, in percent. */
const CPU_CEILINGS = [10, 25, 50, 100];

/**
 * The peak of a CPU sparkline and the top of its y axis: the smallest step
 * that holds the peak. A fixed 0..100 % scale flattens an idle node into an
 * empty box, and a free scale turns noise into cliffs, so it snaps to a few
 * steps the caption names. Gaps and non-finite samples count as no load.
 *
 * @param {(number | null)[]} values - CPU samples in percent, null for gaps
 * @returns {{ peak: number, ceiling: number }} The peak in percent, and 10,
 * 25, 50 or 100
 */
export const cpuScale = values => {
  const peak = Math.max(0, ...values.map(value => finite(value) ?? 0));

  return {
    peak,
    ceiling: CPU_CEILINGS.find(ceiling => peak <= ceiling) ?? 100,
  };
};
