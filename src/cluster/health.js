import { every } from "../core/schedule.js";

/** @import { NodeInfo } from '../services/nodes.js' */
/** @import { ModuleContext } from '../modules.js' */

/** Nodes heartbeat every 15 s; four missed beats make a node stale. */
export const STALE_AFTER_MS = 60_000;
const MONITOR_MS = 15_000;
const KV_NAMESPACE = "cluster";
const KV_STALE_KEY = "stale-nodes";

/**
 * @typedef {NodeInfo & { health: 'online' | 'stale' | 'draining', lastSeenAgoMs: number, leader: boolean,
 *   running: number }} NodeView   running: jobs the node holds (leased or running)
 */

/**
 * @param {NodeInfo} node
 * @param {number} now
 * @param {number} [staleAfterMs]
 * @returns {'online' | 'stale'}
 */
export function nodeHealth(node, now, staleAfterMs = STALE_AFTER_MS) {
  return now - node.lastSeenAt > staleAfterMs ? "stale" : "online";
}

/**
 * Every node with its health, the jobs it holds and whether it holds the leader lease (by the lease row, so it reads
 * the same from any member).
 * @param {Pick<ModuleContext, 'services' | 'clock'>} ctx
 * @param {{ staleAfterMs?: number, leaseName?: string }} [options]
 * @returns {Promise<{ nodes: NodeView[], leader: { nodeId: string, epoch: number, expiresAt: number } | null }>}
 */
export async function clusterView(ctx, options = {}) {
  const now = ctx.clock.now();
  const nodes = await ctx.services.nodes.list();
  const held = await ctx.services.nodes.held();
  const lease = await ctx.services.leases.get(options.leaseName ?? "leader");
  const leader =
    lease && lease.expiresAt > now ? { nodeId: lease.holder, epoch: lease.epoch, expiresAt: lease.expiresAt } : null;
  return {
    leader,
    nodes: nodes.map((node) => {
      const health = nodeHealth(node, now, options.staleAfterMs);
      return {
        ...node,
        health: health === "online" && node.draining ? "draining" : health,
        lastSeenAgoMs: Math.max(0, now - node.lastSeenAt),
        leader: leader?.nodeId === node.id,
        running: held.get(node.id) ?? 0,
      };
    }),
  };
}

/**
 * Leader-side watcher: raises an `alert` event when a node stops heartbeating and another when it comes back. The set
 * of stale nodes lives in `kv`, so a new leader after failover does not repeat alerts the old one already sent.
 * @param {ModuleContext} ctx
 * @param {{ intervalMs?: number, staleAfterMs?: number }} [options]
 */
export function createNodeMonitor(ctx, options = {}) {
  const log = ctx.log.child({ component: "node-monitor" });
  const staleAfterMs = options.staleAfterMs ?? STALE_AFTER_MS;
  /** @type {NodeJS.Timeout | undefined} */
  let timer;
  let busy = false;

  const check = async () => {
    if (!ctx.isLeader()) return;
    const now = ctx.clock.now();
    const nodes = await ctx.services.nodes.list();
    const stored = await ctx.services.kv.get(KV_NAMESPACE, KV_STALE_KEY);
    /** @type {string[]} */
    const known = Array.isArray(stored) ? stored : [];
    const stale = nodes.filter((node) => nodeHealth(node, now, staleAfterMs) === "stale");
    const staleIds = new Set(stale.map((node) => node.id));
    const knownIds = new Set(known);
    for (const node of stale) {
      if (knownIds.has(node.id)) continue;
      const minutes = Math.round((now - node.lastSeenAt) / 60_000);
      await ctx.services.eventsLog.append("alert", {
        subject: { kind: "node", id: node.id },
        data: {
          level: "warn",
          kind: "node.stale",
          nodeId: node.id,
          text: `Node ${node.name} stopped heartbeating (last seen ${minutes} min ago); its jobs are requeued once their leases expire.`,
        },
      });
    }
    for (const node of nodes) {
      if (!knownIds.has(node.id) || staleIds.has(node.id)) continue;
      await ctx.services.eventsLog.append("alert", {
        subject: { kind: "node", id: node.id },
        data: { level: "info", kind: "node.recovered", nodeId: node.id, text: `Node ${node.name} is back.` },
      });
    }
    const next = [...staleIds].toSorted();
    if (next.join(",") !== [...knownIds].toSorted().join(",")) {
      await ctx.services.kv.set(KV_NAMESPACE, KV_STALE_KEY, next);
    }
  };

  const run = async () => {
    if (busy) return;
    busy = true;
    try {
      await check();
    } catch (error) {
      log.warn({ err: error }, "node health check failed");
    } finally {
      busy = false;
    }
  };

  return {
    check: run,
    start() {
      timer = every(options.intervalMs ?? MONITOR_MS, run, (error) =>
        log.warn({ err: error }, "node health check failed"),
      );
    },
    stop() {
      clearInterval(timer);
      timer = undefined;
    },
  };
}
