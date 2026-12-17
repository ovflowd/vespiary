import { createKeyedLocks } from '#core/schedule.mjs';
import { USAGE_LIMITED_KV } from '#services/constants.mjs';

import { CLAIM_PREFIX, CLAIM_TTL_MS } from './constants.mjs';
import { orchestratorOfActor } from './instances.mjs';

/** @import { Logger } from 'pino' */
/** @import { Clock } from '#core/types.d.ts' */
/** @import { Lease, Services } from '#services/types.d.ts' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/**
 * @import {
 *   ClaimKind,
 *   CoordinatedMember,
 *   MemberHealth,
 *   PendingWork,
 *   UsageLimited,
 * } from './types.d.ts'
 */

/**
 * The lease that says which orchestrator handles one request or job.
 *
 * @param {ClaimKind} kind - What is claimed
 * @param {string} id - Its id
 * @returns {string} The lease name
 */
export const claimName = (kind, id) => `${CLAIM_PREFIX}${kind}:${id}`;

/**
 * The pause every eligible orchestrator is in, the one that resets first; null
 * while any of them can still work.
 *
 * @param {MemberHealth[]} healths - The members' health
 * @returns {UsageLimited | null} The shared pause
 */
const sharedLimit = healths => {
  const eligible = healths.filter(health => health.eligible);
  if (eligible.length === 0 || eligible.some(health => !health.limited)) {
    return null;
  }

  const limits = eligible.map(
    health => /** @type {UsageLimited} */ (health.limited)
  );

  return limits.reduce((first, limit) =>
    (limit.resetsAt ?? Infinity) < (first.resetsAt ?? Infinity) ? limit : first
  );
};

/**
 * Shares work between the orchestrators running on this node. Each open
 * request and each finished job is claimed by one orchestrator through a
 * lease in the store, so two never answer the same message or act on the same
 * result, and a new leader finds the claims after a failover. A claim follows
 * its holder while it is healthy; once the holder pauses on a usage limit,
 * fails to start or is stopped, the next look at the item hands it to another.
 * With a single member nothing is leased, as before there were several.
 */
export class Coordinator {
  /** @type {Map<string, CoordinatedMember>} */
  #members = new Map();

  /** @type {Map<string, string>} */
  #owners = new Map();

  #turn = 0;

  #locks = createKeyedLocks();

  #limitSaved = '';

  /**
   * Creates the coordinator of this node.
   *
   * @param {object} deps - What it works with
   * @param {Services} deps.services - The services
   * @param {Clock} deps.clock - The clock
   * @param {Logger} deps.log - The logger
   */
  constructor({ services, clock, log }) {
    this.services = services;
    this.clock = clock;
    this.log = log;
  }

  /**
   * Adds an orchestrator to the rotation.
   *
   * @param {CoordinatedMember} member - The orchestrator
   * @returns {void}
   */
  join(member) {
    this.#members.set(member.id, member);
  }

  /**
   * Takes an orchestrator out of the rotation; its claims move on the next
   * look at them.
   *
   * @param {string} id - The orchestrator
   * @returns {void}
   */
  leave(id) {
    this.#members.delete(id);
  }

  /**
   * The orchestrators in the rotation, in the order they joined.
   *
   * @returns {string[]} Their ids
   */
  ids() {
    return [...this.#members.keys()];
  }

  /**
   * How many waiting items an orchestrator holds, as far as this node
   * assigned them.
   *
   * @param {string} id - The orchestrator
   * @returns {number} The count
   */
  load(id) {
    let count = 0;
    for (const holder of this.#owners.values()) {
      if (holder === id) {
        count += 1;
      }
    }

    return count;
  }

  /**
   * Each member's health, by id.
   *
   * @returns {Promise<Map<string, MemberHealth>>} The health
   */
  async #healths() {
    /** @type {Map<string, MemberHealth>} */
    const healths = new Map();
    for (const member of this.#members.values()) {
      const health = await member.health();
      healths.set(member.id, health);
    }

    return healths;
  }

  /**
   * Picks the orchestrator a new item goes to: the least loaded, or the next
   * in turn.
   *
   * @param {string[]} pool - The healthy orchestrators
   * @returns {Promise<string>} The pick
   */
  async #pick(pool) {
    const settings = await this.services.settings.get('orchestrator');
    if (settings.routing === 'round-robin') {
      const pick = /** @type {string} */ (pool[this.#turn % pool.length]);
      this.#turn += 1;

      return pick;
    }

    return pool.reduce((best, id) =>
      this.load(id) < this.load(best) ? id : best
    );
  }

  /**
   * Records a claim that moved off an orchestrator that cannot work on it.
   *
   * @param {{ kind: ClaimKind, id: string, from: string, to: string }} move
   * - What moved, from whom, to whom
   * @returns {Promise<void>}
   */
  async #handedOff({ kind, id, from, to }) {
    this.log.info({ kind, id, from, to }, 'orchestrator claim handed off');
    await this.services.eventsLog.append('orchestrator.handoff', {
      subject: { kind, id },
      data: { kind, id, from, to },
    });
  }

  /**
   * Keeps a claim with a holder that can still work: renewed well before it
   * runs out, and taken back when it ran out between two looks.
   *
   * @param {string} name - The lease name
   * @param {Lease} current - The claim
   * @returns {Promise<string>} The holder
   */
  async #keep(name, current) {
    if (current.expiresAt - this.clock.now() < CLAIM_TTL_MS / 2) {
      await this.services.leases.acquire(name, current.holder, CLAIM_TTL_MS);
    }

    this.#owners.set(name, current.holder);

    return current.holder;
  }

  /**
   * Hands an item to a healthy orchestrator: the one it belongs with, else
   * the router's pick.
   *
   * @param {{ kind: ClaimKind, id: string, name: string }} item - The item
   * and its lease name
   * @param {Lease | null} current - Its claim, held by one who cannot work
   * @param {{ pool: string[], preferred: string | null }} choice - The
   * healthy orchestrators and the one it belongs with
   * @returns {Promise<string>} The new holder
   */
  async #handTo({ kind, id, name }, current, { pool, preferred }) {
    if (current && current.expiresAt > this.clock.now()) {
      await this.services.leases.release(name, current.holder, current.epoch);
    }

    let target = preferred;
    if (!target || !pool.includes(target)) {
      target = await this.#pick(pool);
    }

    const taken = await this.services.leases.acquire(
      name,
      target,
      CLAIM_TTL_MS
    );
    const holder = taken.acquired ? target : (taken.lease?.holder ?? target);
    this.#owners.set(name, holder);
    if (current && current.holder !== holder) {
      await this.#handedOff({ kind, id, from: current.holder, to: holder });
    }

    return holder;
  }

  /**
   * Decides who handles an item, under its lock.
   *
   * @param {ClaimKind} kind - What it is
   * @param {string} id - Its id
   * @param {string | null} preferred - The orchestrator it belongs with, such
   * as the one that queued a job
   * @returns {Promise<string | null>} The holder
   */
  async #decide(kind, id, preferred) {
    const name = claimName(kind, id);
    const healths = await this.#healths();
    const current = await this.services.leases.get(name);
    const pool = [...healths]
      .filter(([, health]) => health.healthy)
      .map(([member]) => member);

    if (pool.length === 0) {
      // Nobody can work: leave the claim where it is until someone can.
      return current?.holder ?? preferred ?? this.ids()[0] ?? null;
    }

    if (current && pool.includes(current.holder)) {
      return this.#keep(name, current);
    }

    return this.#handTo({ kind, id, name }, current, { pool, preferred });
  }

  /**
   * The orchestrator that handles an item, claiming it for one when nobody
   * healthy holds it. Every member may ask at once: the first decides.
   *
   * @param {ClaimKind} kind - What it is
   * @param {string} id - Its id
   * @param {{ preferred?: string | null }} [options] - The orchestrator it
   * belongs with
   * @returns {Promise<string | null>} The holder; null without members
   */
  assign(kind, id, options = {}) {
    if (this.#members.size <= 1) {
      return Promise.resolve(this.ids()[0] ?? null);
    }

    return this.#locks.run(claimName(kind, id), () =>
      this.#decide(kind, id, options.preferred ?? null)
    );
  }

  /**
   * Whether an orchestrator handles an item.
   *
   * @param {string} member - The orchestrator
   * @param {ClaimKind} kind - What it is
   * @param {string} id - Its id
   * @param {{ preferred?: string | null }} [options] - The orchestrator it
   * belongs with
   * @returns {Promise<boolean>} True when it is the holder
   */
  async owns(member, kind, id, options = {}) {
    const holder = await this.assign(kind, id, options);

    return holder === member;
  }

  /**
   * The part of the waiting work one orchestrator handles. Its claims of items
   * no longer waiting are dropped from the load count.
   *
   * @param {string} member - The orchestrator
   * @param {PendingWork} pending - All the waiting work
   * @param {Map<string, string>} creators - Who created each job
   * @returns {Promise<PendingWork>} Its share
   */
  async share(member, pending, creators) {
    if (this.#members.size <= 1) {
      return pending;
    }

    const requests = [];
    for (const request of pending.requests) {
      const mine = await this.owns(member, 'request', request.id);
      if (mine) {
        requests.push(request);
      }
    }

    const jobs = [];
    for (const job of pending.jobs) {
      const mine = await this.owns(member, 'job', job.id, {
        preferred: orchestratorOfActor(creators.get(job.id)),
      });
      if (mine) {
        jobs.push(job);
      }
    }

    this.#forgetDone(member, pending);

    return { ...pending, requests, jobs };
  }

  /**
   * Stops counting the claims of an orchestrator's items that no longer wait
   * (a request answered but left open), so least-loaded routing weighs what
   * each holds now. The lease stays until it runs out: a follow-up on the
   * request goes back to the same orchestrator while it is fresh.
   *
   * @param {string} member - The orchestrator
   * @param {PendingWork} pending - All the waiting work
   * @returns {void}
   */
  #forgetDone(member, pending) {
    const waiting = new Set([
      ...pending.requests.map(request => claimName('request', request.id)),
      ...pending.jobs.map(job => claimName('job', job.id)),
    ]);
    for (const [name, holder] of this.#owners) {
      if (holder === member && !waiting.has(name)) {
        this.#owners.delete(name);
      }
    }
  }

  /**
   * Forgets the claim of an item that needs nobody any more (a closed request,
   * an acknowledged job).
   *
   * @param {ClaimKind} kind - What it is
   * @param {string} id - Its id
   * @returns {Promise<void>}
   */
  async release(kind, id) {
    const name = claimName(kind, id);
    this.#owners.delete(name);
    await this.services.leases.forget(name);
  }

  /**
   * Writes the usage-limit pause the chat auto-reply and the status read: only
   * when every orchestrator is paused, since the others take over otherwise.
   * A single orchestrator's pause is written whatever its switch, as it always
   * was.
   *
   * @returns {Promise<void>}
   */
  async publishUsageLimit() {
    const byId = await this.#healths();
    const healths = [...byId.values()];
    const limited =
      healths.length === 1
        ? (healths[0]?.limited ?? null)
        : sharedLimit(healths);
    const json = JSON.stringify(limited);
    if (json === this.#limitSaved) {
      return;
    }

    const { namespace, key } = USAGE_LIMITED_KV;
    if (limited) {
      await this.services.kv.set(namespace, key, limited);
    } else {
      await this.services.kv.delete(namespace, key);
    }

    this.#limitSaved = json;
  }
}

/**
 * The coordinator of an orchestrator that runs alone, as one created without
 * the module does.
 *
 * @param {Pick<ModuleContext, 'services' | 'clock' | 'log'>} ctx - The module
 * context
 * @returns {Coordinator} The coordinator
 */
export const soloCoordinator = ctx =>
  new Coordinator({ services: ctx.services, clock: ctx.clock, log: ctx.log });
