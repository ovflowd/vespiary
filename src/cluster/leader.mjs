import { EventEmitter } from 'node:events';

import { createClock } from '#core/clock.mjs';

import { ELECTION_DEFAULTS, LEADER_LEASE } from './constants.mjs';

/** @import { Lease } from '#services/types.d.ts' */
/**
 * @import {
 *   ChangeListener,
 *   ElectorContext,
 *   ElectorOptions,
 *   LeaderElector,
 * } from './types.d.ts'
 */

/**
 * A satellite never leads: the primary is its single orchestrator.
 *
 * @returns {LeaderElector} An elector that never wins
 */
const createFollower = () => ({
  /**
   * Does nothing: there is no election.
   *
   * @returns {Promise<void>}
   */
  start: async () => {},

  /**
   * Does nothing: there is no lease.
   *
   * @returns {Promise<void>}
   */
  stop: async () => {},

  /**
   * Never leads.
   *
   * @returns {boolean} Always false
   */
  isLeader: () => false,

  /**
   * Has no leadership epoch.
   *
   * @returns {number} Always 0
   */
  epoch: () => 0,

  /**
   * Holds no lease to verify.
   *
   * @returns {Promise<boolean>} Always false
   */
  verify: async () => false,

  /**
   * Does nothing: there is no election.
   *
   * @returns {Promise<void>}
   */
  refresh: async () => {},

  /**
   * Never changes, so never calls a listener.
   *
   * @returns {void}
   */
  on: () => {},

  /**
   * Never changes, so never calls a listener.
   *
   * @returns {void}
   */
  off: () => {},
});

/**
 * Lease-based leadership over the shared store. See `createLeaderElector`.
 *
 * @implements {LeaderElector}
 */
class LeaderElection {
  #emitter = new EventEmitter();

  #services;
  #nodeId;
  #clock;
  #monotonic;
  #log;
  #ttlMs;
  #renewMs;
  #name;

  /**
   * On SQLite no other node can take the lead, while one long statement or
   * disk sync holds up every renewal behind it: a late one still counts.
   */
  #alone;

  /** @type {Lease | null} */
  #lease = null;

  /**
   * Monotonic time at which the last successful acquire or renew started:
   * the row is valid until at least this + TTL.
   */
  #renewedAt = 0;

  /** @type {NodeJS.Timeout | undefined} */
  #timer;

  /** @type {NodeJS.Timeout | undefined} */
  #deadline;

  /** @type {Promise<void> | null} */
  #inFlight = null;

  #stopped = false;
  #starting = false;

  /**
   * Creates an election for one node.
   *
   * @param {ElectorContext} ctx - Services, log, node id and clocks
   * @param {ElectorOptions} options - Lease TTL, renewal period and name
   */
  constructor(ctx, options) {
    this.#services = ctx.services;
    this.#nodeId = ctx.nodeId;
    this.#clock = ctx.clock ?? createClock();
    this.#monotonic = ctx.monotonic ?? (() => performance.now());
    this.#log = ctx.log.child({ component: 'leader' });
    this.#ttlMs = options.ttlMs ?? ELECTION_DEFAULTS.ttlMs;
    this.#renewMs = options.renewMs ?? ELECTION_DEFAULTS.renewMs;
    this.#name = options.name ?? LEADER_LEASE;
    this.#alone = ctx.config.store?.driver === 'sqlite';
  }

  /**
   * Runs the first election round, then renews periodically. The daemon
   * starts its module registry after this resolves and reads `isLeader()`
   * then, so the first win is not announced: emitting it would start
   * leader-only modules ahead of the node-wide ones.
   *
   * @returns {Promise<void>}
   */
  async start() {
    this.#stopped = false;
    this.#starting = true;

    try {
      await this.refresh();
    } finally {
      this.#starting = false;
    }

    this.#timer = setInterval(() => this.refresh(), this.#renewMs);
    this.#timer.unref();
  }

  /**
   * Stops renewing and steps down, releasing the lease unless told not to.
   *
   * @param {{ release?: boolean }} [options] - `release: false` keeps the
   * lease row, like a crash would
   * @returns {Promise<void>}
   */
  async stop(options = {}) {
    this.#stopped = true;
    clearInterval(this.#timer);
    this.#timer = undefined;
    clearTimeout(this.#deadline);
    await this.#inFlight;

    const held = this.#lease;

    if (!held) {
      return;
    }

    await this.#stepDown('stopping');

    if (options.release === false) {
      return;
    }

    try {
      await this.#services.leases.release(this.#name, this.#nodeId, held.epoch);
    } catch (error) {
      this.#log.warn(
        { err: error },
        'could not release the leader lease; peers take over after its TTL'
      );
    }
  }

  /**
   * Whether this node holds the lease.
   *
   * @returns {boolean} True while leading
   */
  isLeader() {
    return this.#lease !== null;
  }

  /**
   * The fencing epoch of the current leadership.
   *
   * @returns {number} The epoch, or 0 when not leading
   */
  epoch() {
    return this.#lease?.epoch ?? 0;
  }

  /**
   * Re-reads the lease row; steps down when this node no longer holds it.
   *
   * @returns {Promise<boolean>} True only while this node still holds the
   * lease at the same epoch
   */
  async verify() {
    const held = this.#lease;

    if (!held) {
      return false;
    }

    const current = await this.#services.leases.get(this.#name);
    const valid =
      current !== null &&
      current.holder === this.#nodeId &&
      current.epoch === held.epoch &&
      current.expiresAt > this.#clock.now();

    if (!valid && this.#lease === held) {
      await this.#stepDown('fenced');
    }

    return valid;
  }

  /**
   * Runs one election round now, joining the round already running.
   *
   * @returns {Promise<void>}
   */
  refresh() {
    this.#inFlight ??= this.#runRound();

    return this.#inFlight;
  }

  /**
   * Subscribes to leadership changes.
   *
   * @param {'change'} event - The event name
   * @param {ChangeListener} listener - Called with the new leader state
   * @returns {void}
   */
  on(event, listener) {
    this.#emitter.on(event, listener);
  }

  /**
   * Unsubscribes from leadership changes.
   *
   * @param {'change'} event - The event name
   * @param {ChangeListener} listener - The listener to remove
   * @returns {void}
   */
  off(event, listener) {
    this.#emitter.off(event, listener);
  }

  /**
   * Runs a round and clears the in-flight marker after it.
   *
   * @returns {Promise<void>}
   */
  async #runRound() {
    try {
      await this.#round();
    } finally {
      this.#inFlight = null;
    }
  }

  /**
   * Renews the lease while leading, else tries to acquire it.
   *
   * @returns {Promise<void>}
   */
  async #round() {
    if (this.#lease) {
      await this.#renew(this.#lease);

      return;
    }

    if (!this.#stopped) {
      await this.#acquire();
    }
  }

  /**
   * Renews a held lease, stepping down when it is lost or renewals keep
   * failing for more than TTL/2.
   *
   * @param {Lease} held - The lease this node holds
   * @returns {Promise<void>}
   */
  async #renew(held) {
    const started = this.#monotonic();
    let ok;

    try {
      ok = await this.#services.leases.renew(
        this.#name,
        this.#nodeId,
        held.epoch,
        this.#ttlMs
      );
    } catch (error) {
      if (this.#monotonic() - this.#renewedAt > this.#ttlMs / 2) {
        await this.#stepDown('renewal failing');
      } else {
        this.#log.warn({ err: error }, 'lease renewal failed, retrying');
      }

      return;
    }

    if (!ok) {
      await this.#stepDown('lease lost');

      if (!this.#stopped) {
        await this.#acquire();
      }

      return;
    }

    // A renewal that lands after the stall already stepped down is not taken
    // back here: the next round acquires again, timed from its own start.
    if (this.#lease === held) {
      this.#renewed(started);
    }
  }

  /**
   * Tries to take the lease.
   *
   * @returns {Promise<void>}
   */
  async #acquire() {
    try {
      const asked = this.#monotonic();
      const result = await this.#services.leases.acquire(
        this.#name,
        this.#nodeId,
        this.#ttlMs
      );

      if (result.acquired && result.lease && !this.#stopped) {
        this.#renewed(asked);
        await this.#becomeLeader(result.lease);
      }
    } catch (error) {
      this.#log.warn({ err: error }, 'leader election round failed');
    }
  }

  /**
   * Steps down TTL/2 after the last successful renewal unless another one
   * lands first, on time rather than at the next renewal tick, so a stalled
   * store call cannot stretch it.
   *
   * @param {number} started - Monotonic time the renewal started
   * @returns {void}
   */
  #renewed(started) {
    this.#renewedAt = started;
    clearTimeout(this.#deadline);

    if (this.#alone) {
      return;
    }

    const delay = Math.max(0, started + this.#ttlMs / 2 - this.#monotonic());

    this.#deadline = setTimeout(() => {
      if (this.#lease) {
        void this.#stepDown('renewal stalled');
      }
    }, delay);
    this.#deadline.unref();
  }

  /**
   * Takes leadership and announces it (except during `start`).
   *
   * @param {Lease} next - The acquired lease
   * @returns {Promise<void>}
   */
  async #becomeLeader(next) {
    this.#lease = next;
    this.#log.info({ epoch: next.epoch }, 'became leader');

    if (!this.#starting) {
      this.#emitter.emit('change', true);
    }

    await this.#record({ leader: true, epoch: next.epoch, reason: 'acquired' });
  }

  /**
   * Gives up leadership and announces it.
   *
   * @param {string} reason - Why, for the log and the event
   * @returns {Promise<void>}
   */
  async #stepDown(reason) {
    if (!this.#lease) {
      return;
    }

    const { epoch } = this.#lease;

    this.#lease = null;
    clearTimeout(this.#deadline);
    this.#log.warn({ epoch, reason }, 'stepped down as leader');
    this.#emitter.emit('change', false);
    await this.#record({ leader: false, epoch, reason });
  }

  /**
   * Whether a change is news: a clean stop is not (whoever acquires next says
   * so), nor is this node taking back a lead the last `leader.changed` already
   * gave it, as a restarted standalone node does on every start.
   *
   * @param {{ leader: boolean, reason: string }} change - The new state and why
   * @returns {Promise<boolean>} True when it should be recorded
   */
  async #isNews({ leader, reason }) {
    if (!leader) {
      return reason !== 'stopping';
    }

    const last = await this.#services.eventsLog.latest('leader.changed');

    return !(last?.data.nodeId === this.#nodeId && last.data.leader === true);
  }

  /**
   * Appends a `leader.changed` event when the leader actually changed; a
   * failure is only logged.
   *
   * @param {{ leader: boolean, epoch: number, reason: string }} change - The
   * new state, its epoch and why
   * @returns {Promise<void>}
   */
  async #record({ leader, epoch, reason }) {
    const nodeId = this.#nodeId;

    try {
      const news = await this.#isNews({ leader, reason });
      if (!news) {
        return;
      }

      await this.#services.eventsLog.append('leader.changed', {
        subject: { kind: 'node', id: nodeId },
        data: { nodeId, leader, epoch, reason },
      });
    } catch (error) {
      this.#log.debug({ err: error }, 'could not record the leadership change');
    }
  }
}

/**
 * Lease-based leader election over the shared store (sqlite for a single
 * node, postgres for members). The lease row is a compare-and-set on `epoch`:
 * a takeover bumps it, so the epoch doubles as the fencing token leader-only
 * work can check with `verify()`. Satellites never lead: the primary is their
 * single orchestrator.
 *
 * @param {ElectorContext} ctx - Config, services, log, node id and clocks
 * @param {ElectorOptions} [options] - Lease TTL, renewal period and name
 * @returns {LeaderElector} The elector
 */
export const createLeaderElector = (ctx, options = {}) =>
  ctx.config.cluster.mode === 'satellite'
    ? createFollower()
    : new LeaderElection(ctx, options);
