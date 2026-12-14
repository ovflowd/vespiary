import { EventEmitter } from "node:events";

import { createClock } from "../core/clock.js";

/** @import { ModuleContext } from '../modules.js' */
/** @import { Lease } from '../services/leases.js' */

export const LEADER_LEASE = "leader";

/**
 * Spec §14: TTL 20 s, renewed every 5 s; a leader that cannot renew for more than TTL/2 steps down, which leaves the
 * other half of the TTL for its leader-only modules to stop (`LEADER_STOP_TIMEOUT_MS` in modules.js) before a peer
 * may take over.
 */
export const ELECTION_DEFAULTS = Object.freeze({ ttlMs: 20_000, renewMs: 5_000 });

/**
 * @typedef {object} LeaderElector
 * @property {() => Promise<void>} start   first election round; a win here is not emitted as `change`
 * @property {(options?: { release?: boolean }) => Promise<void>} stop
 *   `release: false` keeps the lease row as is, like a crash would (tests)
 * @property {() => boolean} isLeader
 * @property {() => number} epoch    fencing epoch of the current leadership (0 when not leader)
 * @property {() => Promise<boolean>} verify
 *   re-reads the lease row: true only while this node still holds it at the same epoch; steps down otherwise
 * @property {() => Promise<void>} refresh   runs one election round now
 * @property {(event: 'change', listener: (isLeader: boolean) => void) => void} on
 * @property {(event: 'change', listener: (isLeader: boolean) => void) => void} off
 */

/**
 * @typedef {object} ElectorOptions
 * @property {number} [ttlMs]
 * @property {number} [renewMs]
 * @property {string} [name]      lease name (default `leader`)
 */

/**
 * Lease-based leader election over the shared store (sqlite for a single node, postgres for members). The lease row is
 * a compare-and-set on `epoch`: a takeover bumps it, so the epoch doubles as the fencing token leader-only work can
 * check with `verify()`. Satellites never lead: the primary is their single orchestrator.
 * @param {Pick<ModuleContext, 'config' | 'services' | 'log' | 'nodeId'> & { clock?: ModuleContext['clock'],
 *   monotonic?: () => number }} ctx
 *   `monotonic` measures time since the last renewal (default `performance.now`), so a wall-clock step on this node
 *   cannot keep it leading past the TTL
 * @param {ElectorOptions} [options]
 * @returns {LeaderElector}
 */
export function createLeaderElector(ctx, options = {}) {
  const emitter = new EventEmitter();
  const on = /** @type {LeaderElector['on']} */ (
    (event, listener) => {
      emitter.on(event, listener);
    }
  );
  const off = /** @type {LeaderElector['off']} */ (
    (event, listener) => {
      emitter.off(event, listener);
    }
  );

  if (ctx.config.cluster.mode === "satellite") {
    return {
      async start() {},
      async stop() {},
      isLeader: () => false,
      epoch: () => 0,
      verify: async () => false,
      refresh: async () => {},
      on,
      off,
    };
  }

  const { services, nodeId } = ctx;
  const clock = ctx.clock ?? createClock();
  const monotonic = ctx.monotonic ?? (() => performance.now());
  const log = ctx.log.child({ component: "leader" });
  const ttlMs = options.ttlMs ?? ELECTION_DEFAULTS.ttlMs;
  const renewMs = options.renewMs ?? ELECTION_DEFAULTS.renewMs;
  const name = options.name ?? LEADER_LEASE;

  /** @type {Lease | null} */
  let lease = null;
  /** Monotonic time at which the last successful acquire/renew started: the row is valid until at least this + TTL. */
  let renewedAt = 0;
  /** @type {NodeJS.Timeout | undefined} */
  let timer;
  /** @type {NodeJS.Timeout | undefined} */
  let deadline;
  /** @type {Promise<void> | null} */
  let inFlight = null;
  let stopped = false;
  let starting = false;

  /**
   * @param {boolean} leader
   * @param {number} epoch
   * @param {string} reason
   */
  const record = async (leader, epoch, reason) => {
    try {
      await services.eventsLog.append("leader.changed", {
        subject: { kind: "node", id: nodeId },
        data: { nodeId, leader, epoch, reason },
      });
    } catch (error) {
      log.debug({ err: error }, "could not record the leadership change");
    }
  };

  /**
   * Steps down TTL/2 after the last successful renewal unless another one lands first, on time rather than at the
   * next renewal tick, so a stalled store call cannot stretch it.
   * @param {number} started
   */
  const renewed = (started) => {
    renewedAt = started;
    clearTimeout(deadline);
    deadline = setTimeout(
      () => {
        if (lease) void stepDown("renewal stalled");
      },
      Math.max(0, started + ttlMs / 2 - monotonic()),
    );
    deadline.unref();
  };

  /** @param {Lease} next */
  const becomeLeader = async (next) => {
    lease = next;
    log.info({ epoch: next.epoch }, "became leader");
    if (!starting) emitter.emit("change", true);
    await record(true, next.epoch, "acquired");
  };

  /** @param {string} reason */
  const stepDown = async (reason) => {
    if (!lease) return;
    const { epoch } = lease;
    lease = null;
    clearTimeout(deadline);
    log.warn({ epoch, reason }, "stepped down as leader");
    emitter.emit("change", false);
    await record(false, epoch, reason);
  };

  const round = async () => {
    if (lease) {
      const started = monotonic();
      try {
        const held = lease;
        const ok = await services.leases.renew(name, nodeId, held.epoch, ttlMs);
        // A renewal that lands after the stall already stepped down is not taken back here: the next round acquires
        // again, timed from its own start.
        if (ok) {
          if (lease === held) renewed(started);
          return;
        }
        await stepDown("lease lost");
      } catch (error) {
        if (monotonic() - renewedAt > ttlMs / 2) await stepDown("renewal failing");
        else log.warn({ err: error }, "lease renewal failed, retrying");
        return;
      }
    }
    if (stopped) return;
    try {
      const asked = monotonic();
      const result = await services.leases.acquire(name, nodeId, ttlMs);
      if (result.acquired && result.lease && !stopped) {
        renewed(asked);
        await becomeLeader(result.lease);
      }
    } catch (error) {
      log.warn({ err: error }, "leader election round failed");
    }
  };

  const refresh = () => {
    inFlight ??= round().finally(() => {
      inFlight = null;
    });
    return inFlight;
  };

  return {
    async start() {
      stopped = false;
      // The daemon starts its module registry after this resolves and reads isLeader() then, so the first win is not
      // announced: emitting it would start leader-only modules ahead of the node-wide ones.
      starting = true;
      try {
        await refresh();
      } finally {
        starting = false;
      }
      timer = setInterval(() => {
        void refresh();
      }, renewMs);
      timer.unref();
    },

    async stop(stopOptions = {}) {
      stopped = true;
      clearInterval(timer);
      timer = undefined;
      clearTimeout(deadline);
      await inFlight;
      const held = lease;
      if (!held) return;
      await stepDown("stopping");
      if (stopOptions.release === false) return;
      try {
        await services.leases.release(name, nodeId, held.epoch);
      } catch (error) {
        log.warn({ err: error }, "could not release the leader lease; peers take over after its TTL");
      }
    },

    isLeader: () => lease !== null,
    epoch: () => lease?.epoch ?? 0,

    async verify() {
      const held = lease;
      if (!held) return false;
      const current = await services.leases.get(name);
      const valid =
        current !== null &&
        current.holder === nodeId &&
        current.epoch === held.epoch &&
        current.expiresAt > clock.now();
      if (!valid && lease === held) await stepDown("fenced");
      return valid;
    },

    refresh,
    on,
    off,
  };
}
