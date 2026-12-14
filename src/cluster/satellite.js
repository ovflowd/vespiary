import { isVespiaryError } from "../core/errors.js";
import { VERSION } from "../core/version.js";

/** @import { ModuleContext } from '../modules.js' */
/** @import { RemoteQueueClient } from './remote-queue.js' */

const HEARTBEAT_MS = 15_000;
const RETRY_MIN_MS = 2_000;
const RETRY_MAX_MS = 60_000;

/**
 * Keeps a satellite registered on its primary: joins (binding the node token to this node id), then heartbeats every
 * 15 s with the host stats the local metrics module keeps on this node's row. Rejoins when the primary forgot the
 * node, and mirrors the primary's drain flag locally so the executor stops leasing. Never throws: an unreachable
 * primary is retried with backoff.
 * @param {ModuleContext} ctx
 * @param {{ client: RemoteQueueClient, intervalMs?: number, retryMinMs?: number, retryMaxMs?: number }} options
 */
export function createSatelliteAgent(ctx, options) {
  const { client } = options;
  const log = ctx.log.child({ component: "satellite" });
  const intervalMs = options.intervalMs ?? HEARTBEAT_MS;
  const retryMinMs = options.retryMinMs ?? RETRY_MIN_MS;
  const retryMaxMs = options.retryMaxMs ?? RETRY_MAX_MS;
  let joined = false;
  let failures = 0;
  let stopped = true;
  /** @type {NodeJS.Timeout | undefined} */
  let timer;
  /** @type {Promise<void> | null} */
  let running = null;

  const join = async () => {
    const result = await client.join({
      nodeId: ctx.nodeId,
      name: ctx.config.cluster.nodeName,
      labels: ctx.config.cluster.labels,
      capacity: ctx.config.cluster.capacity,
      version: VERSION,
    });
    joined = true;
    log.info({ primary: client.baseUrl, instance: result.primary.instance }, "joined the primary");
  };

  const beat = async () => {
    const self = await ctx.services.nodes.get(ctx.nodeId);
    const result = await client.nodeHeartbeat({ stats: self.stats });
    if (result.draining !== self.draining) {
      await ctx.services.nodes.setDraining(ctx.nodeId, result.draining, { by: "primary" });
    }
  };

  /** @returns {Promise<boolean>} true when the round reached the primary */
  const round = async () => {
    try {
      if (!joined) await join();
      await beat();
      failures = 0;
      return true;
    } catch (error) {
      failures += 1;
      if (isVespiaryError(error) && (error.code === "E_NOT_FOUND" || error.code === "E_FORBIDDEN")) joined = false;
      const level = failures === 1 || failures % 20 === 0 ? "warn" : "debug";
      log[level]({ err: error, failures }, "satellite could not reach the primary");
      return false;
    }
  };

  const loop = async () => {
    const ok = await round();
    running = null;
    schedule(ok ? intervalMs : Math.min(retryMaxMs, retryMinMs * 2 ** Math.min(failures - 1, 10)));
  };

  /** @param {number} ms */
  const schedule = (ms) => {
    if (stopped) return;
    timer = setTimeout(() => {
      running = loop();
    }, ms);
    timer.unref();
  };

  return {
    /** Runs one join/heartbeat round now. */
    runOnce: round,
    isJoined: () => joined,
    start() {
      stopped = false;
      schedule(0);
    },
    async stop() {
      stopped = true;
      clearTimeout(timer);
      await running;
    },
  };
}
