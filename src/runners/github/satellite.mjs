import { randomUUID } from 'node:crypto';

import { STALE_AFTER_MS } from '#cluster/constants.mjs';
import { unavailable } from '#core/errors.mjs';
import { scrubText } from '#core/scrub.mjs';

import { INACTIVE_UNIT } from '../constants.mjs';
import { CI_START_TIMEOUT_MS } from './constants.mjs';
import { CI_RECEIPT_CALL_PREFIX } from './protocol.mjs';
import { runnerDownload } from './registrar.mjs';

/** @import { NodeInfo } from '#services/types.d.ts' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/**
 * @import {
 *   PoolStatus,
 *   ReconcilerDeps,
 *   RunnerPool,
 *   RunnerTunnel,
 *   UnitState,
 * } from '../types.d.ts'
 */
/**
 * @import {
 *   CiHost,
 *   CiStart,
 *   CleanupRecord,
 *   GithubClient,
 *   GithubScope,
 *   HookEvent,
 * } from './types.d.ts'
 */

/** The longest text from a node kept in a status. */
const MAX_NODE_TEXT = 500;

/**
 * What a pool settles to while its satellite cannot be asked: nothing
 * starts, and runners there keep serving the jobs they hold.
 *
 * @type {Record<string, string>}
 */
const UNREACHABLE_STATE = {
  running: 'down',
  drained: 'draining',
  stopped: 'stopping',
};

/**
 * The slots of a GitHub pool on a satellite, as the satellite reported them
 * for this pass, driven over its tunnel. The primary keeps the GitHub
 * credential and mints; the satellite gets one start at a time.
 *
 * @param {RunnerTunnel} tunnel - The tunnels held here
 * @param {NodeInfo} node - The satellite
 * @param {number[]} slots - The pool's slots
 * @returns {Promise<CiHost | null>} The host, or null when root installed
 * no GitHub slots there
 */
const remoteCiHost = async (tunnel, node, slots) => {
  const since = tunnel.info?.(node.id).since ?? null;
  const seen = await tunnel.call(node.id, 'ci.observe', {
    passId: `${CI_RECEIPT_CALL_PREFIX}${randomUUID()}`,
    slots,
  });

  if (!seen.install) {
    return null;
  }

  /** @type {Map<number, any>} */
  const bySlot = new Map(
    seen.slots.map((/** @type {any} */ item) => [item.n, item])
  );

  return {
    install: seen.install,
    /**
     * Whether the tunnel this pass used is still the node's tunnel here.
     *
     * @returns {boolean} True while it is
     */
    current: () =>
      tunnel.connected(node.id) &&
      (tunnel.info?.(node.id).since ?? null) === since,
    /**
     * The slots' units, as the node showed them.
     *
     * @param {number[]} ns - The slots
     * @returns {Promise<Map<number, UnitState>>} Their units
     */
    units: async ns =>
      new Map(ns.map(n => [n, bySlot.get(n)?.unit ?? INACTIVE_UNIT])),
    /**
     * Free bytes on the node's runners filesystem.
     *
     * @returns {Promise<number | null>} The bytes
     */
    diskFree: async () => seen.diskFree,
    /**
     * A slot's hook events, which the node read and deleted.
     *
     * @param {number} n - The slot
     * @returns {Promise<HookEvent[]>} The events
     */
    events: async n => bySlot.get(n)?.events ?? [],
    /**
     * What a slot's last cleanup recorded.
     *
     * @param {number} n - The slot
     * @returns {Promise<CleanupRecord | null>} The record
     */
    cleanup: async n => bySlot.get(n)?.cleanup ?? null,
    /**
     * Whether a slot runs a job.
     *
     * @param {number} n - The slot
     * @returns {Promise<boolean>} True when it does
     */
    workerAlive: async n => bySlot.get(n)?.worker ?? false,
    /**
     * The memory a slot uses.
     *
     * @param {number} n - The slot
     * @returns {Promise<number | null>} The bytes
     */
    memoryOf: async n => bySlot.get(n)?.memory ?? null,
    /**
     * Finds the newest runner on GitHub here, with the pool's credential,
     * and has the node fetch and verify it.
     *
     * @param {GithubClient} client - The pool's client
     * @param {GithubScope} scope - Its scope
     * @returns {Promise<string | null>} The version, null while the node
     * still fetches it
     */
    async ensureRunner(client, scope) {
      const download = await runnerDownload(client, scope, seen.install.arch);

      if (seen.runner === download.version) {
        return download.version;
      }

      const answer = await tunnel.call(node.id, 'ci.release', {
        version: download.version,
        filename: download.filename,
        sha256: download.sha256,
      });

      if (answer.error) {
        throw unavailable(
          `${node.name} could not fetch runner ${download.version}: ${scrubText(answer.error, MAX_NODE_TEXT)}`
        );
      }

      return answer.version === download.version ? download.version : null;
    },
    /**
     * Hands a slot its start over the tunnel.
     *
     * @param {number} n - The slot
     * @param {CiStart} start - Its start
     * @returns {Promise<string | null | undefined>} The prior receipt for
     * a cleanup retry when the satellite supports it
     */
    async start(n, start) {
      const prefix = start.cleanupOnly ? CI_RECEIPT_CALL_PREFIX : '';
      const answer = await tunnel.call(
        node.id,
        'ci.start',
        { slot: n, startId: `${prefix}${randomUUID()}`, ...start },
        { timeoutMs: CI_START_TIMEOUT_MS }
      );

      return answer.cleanupBefore;
    },
    /**
     * Stops a slot's unit on the node.
     *
     * @param {number} n - The slot
     * @returns {Promise<void>}
     */
    async stop(n) {
      await tunnel.call(node.id, 'ci.stop', { slot: n });
    },
  };
};

/**
 * The status of a pool whose satellite cannot be asked: what the pool last
 * reported (its registrations, so it is not removed while GitHub still has
 * runners of it), the state it settles to, and why.
 *
 * @param {RunnerPool} pool - The pool
 * @param {string} why - The reason, shown to admins
 * @param {number} now - The time
 * @returns {PoolStatus} The status
 */
const unreachable = (pool, why, now) => {
  const state = UNREACHABLE_STATE[pool.desired] ?? 'down';

  return {
    ...pool.status,
    state,
    lastError: scrubText(why, MAX_NODE_TEXT),
    downSince: state === 'down' ? (pool.status.downSince ?? now) : null,
  };
};

/**
 * Where a GitHub pool on a satellite runs this pass, from the node that
 * holds the satellite's tunnel: its slots over the tunnel, a status that
 * says why they cannot be reached, or null when another node reconciles it.
 * A satellite offline for longer than a heartbeat's grace is marked by the
 * leader; nothing is minted for it until it is back.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {ReconcilerDeps} deps - The tunnels
 * @param {{ pool: RunnerPool, notInstalled: PoolStatus }} target - The pool
 * and the status of a node without the install
 * @returns {Promise<CiHost | PoolStatus | null>} The host, a status, or null
 */
export const satelliteCiHost = async (ctx, deps, { pool, notInstalled }) => {
  const tunnel = deps.tunnel?.(ctx) ?? null;
  const node = await ctx.services.nodes.get(pool.nodeId);
  const now = ctx.clock.now();

  if (!tunnel) {
    return null;
  }

  if (!tunnel.connected(node.id)) {
    const stale = now - node.lastSeenAt > STALE_AFTER_MS;

    return ctx.isLeader() && stale
      ? unreachable(
          pool,
          `${node.name} is offline: no runners start there until it is back`,
          now
        )
      : null;
  }

  const slots = await ctx.services.runners.listSlots(pool.id);

  try {
    const host = await remoteCiHost(
      tunnel,
      node,
      slots.map(slot => slot.n)
    );

    return (
      host ?? {
        ...notInstalled,
        detail: `run vespiary install runners --kind github as root on ${node.name}`,
      }
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);

    // Gone from here meanwhile: the member it reconnected to, or the
    // leader, says what it is now.
    return tunnel.connected(node.id)
      ? unreachable(pool, `${node.name}: ${message}`, now)
      : null;
  }
};

/**
 * Drops the memos (client, runner list) of pools removed since: the
 * satellites' timer sees every pool, and a memo would otherwise stay
 * forever.
 *
 * @param {Pick<ModuleContext, 'services'>} ctx - The module context
 * @param {Map<string, unknown>} memos - The memos, by pool id
 * @returns {Promise<void>}
 */
export const forgetRemovedPools = async (ctx, memos) => {
  const pools = await ctx.services.runners.listPools();
  const ids = new Set(pools.map(pool => pool.id));

  for (const id of memos.keys()) {
    if (!ids.has(id)) {
      memos.delete(id);
    }
  }
};

/**
 * The GitHub pools of satellites. Their slots are driven from here over the
 * satellite's tunnel: the GitHub credential never leaves this store.
 *
 * @param {ModuleContext} ctx - The module context
 * @returns {Promise<RunnerPool[]>} The pools
 */
export const satellitePools = async ctx => {
  const nodes = await ctx.services.nodes.list();
  const remote = new Set(
    nodes.filter(node => node.role === 'satellite').map(node => node.id)
  );

  if (remote.size === 0) {
    return [];
  }

  const pools = await ctx.services.runners.listPools();

  return pools.filter(
    pool => remote.has(pool.nodeId) && pool.kind === 'github'
  );
};
