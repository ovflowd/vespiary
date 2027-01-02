import { join } from 'node:path';

import { conflict, unavailable } from '#core/errors.mjs';
import { readTextFile } from '#core/fs.mjs';
import { cutText } from '#core/text.mjs';

import { INACTIVE_UNIT } from '../constants.mjs';
import { ciUnit, runnerLayout } from '../manifest.mjs';
import { nodeRunnerDeps } from '../node-deps.mjs';
import { localCiHost, requireCiSlot, startCiSlot } from './ci-host.mjs';
import { CI_STARTS_KEPT } from './constants.mjs';
import { CI_RECEIPT_CALL_PREFIX } from './protocol.mjs';
import { cachedVersion, pinnedDownload } from './release.mjs';
import { githubInstall } from './slot-scripts.mjs';

/** @import { Logger } from 'pino' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { ReconcilerDeps, RunnerManifest, UnitState } from '../types.d.ts' */
/** @import { CiStart, RunnerDownload } from './types.d.ts' */

/** The longest cleanup detail reported. */
const MAX_DETAIL = 200;

/** The longest reason a runner was not fetched the primary takes. */
const MAX_ERROR = 500;

/**
 * What a call needs on this node: the runners module's collaborators and
 * the root-owned manifest, the ceiling of what the primary may drive. A node
 * without the `runners` capability, or one that drives a GitHub pool of its
 * own, refuses.
 *
 * @param {ModuleContext} ctx - The node's module context
 * @returns {Promise<{ deps: ReconcilerDeps,
 * manifest: RunnerManifest | null }>} The collaborators and the install
 */
const nodeInstall = async ctx => {
  const self = await ctx.services.nodes.get(ctx.nodeId);

  if (!self.capabilities.includes('runners')) {
    throw conflict(`${self.name} does not have the runners capability`);
  }

  const own = await ctx.services.runners.listPools({ nodeId: ctx.nodeId });

  if (own.some(pool => pool.kind === 'github')) {
    throw conflict(
      `${self.name} drives a GitHub pool of its own: remove it there first`
    );
  }

  const deps = nodeRunnerDeps(ctx);
  const settings = await ctx.services.settings.get('runners');
  const manifest = await deps.readManifest(settings.manifest);

  return { deps, manifest };
};

/**
 * The install with GitHub slots, or a refusal.
 *
 * @param {ModuleContext} ctx - The node's module context
 * @returns {Promise<{ deps: ReconcilerDeps, manifest: RunnerManifest }>}
 * The collaborators and the install
 */
const githubInstalled = async ctx => {
  const { deps, manifest } = await nodeInstall(ctx);

  if (!manifest?.github) {
    throw conflict(
      'no GitHub Actions slots are installed here: run vespiary install runners --kind github as root'
    );
  }

  return { deps, manifest };
};

/**
 * Where a slot's last start id is kept: beside its start file, in the
 * daemon's own folder.
 *
 * @param {RunnerManifest} manifest - The install
 * @param {number} n - The slot
 * @returns {string} The file
 */
const startMarker = (manifest, n) =>
  join(manifest.vespiaryHome, 'runners', 'github', `slot-${n}.start-id`);

/**
 * A unit as the op reports it.
 *
 * @param {UnitState} unit - What systemd showed
 * @returns {UnitState} The fields the primary reads
 */
const unitView = unit => ({
  activeState: unit.activeState,
  subState: unit.subState,
  mainPid: unit.mainPid,
  result: unit.result,
  exitStatus: unit.exitStatus ?? null,
});

/**
 * Everything a pass of the primary reads of this node's GitHub slots: the
 * install, each slot's unit, hook events (read and deleted here), cleanup
 * record, worker and memory, the free disk and the cached runner.
 *
 * @param {ModuleContext} ctx - The node's module context
 * @param {{ slots: number[], log: Logger, receipts: boolean }} input - The slots the pool has
 * and the log
 * @returns {Promise<object>} The observation
 */
const observe = async (ctx, { slots, log, receipts }) => {
  const { deps, manifest } = await nodeInstall(ctx);

  if (!manifest?.github) {
    return { install: null, diskFree: null, runner: null, slots: [] };
  }

  const host = localCiHost(deps, manifest, log);
  const ns = slots.filter(n => host.install.slots.some(slot => slot.n === n));
  const units = await host.units(ns);
  const seen = [];

  for (const n of ns) {
    const events = await host.events(n);
    const cleanup = await host.cleanup(n);
    const { receipt, ...record } = cleanup ?? {};
    const worker = await host.workerAlive(n);
    const memory = await host.memoryOf(n);
    seen.push({
      n,
      unit: unitView(units.get(n) ?? INACTIVE_UNIT),
      events,
      cleanup: cleanup
        ? {
            ...record,
            detail: cutText(cleanup.detail, MAX_DETAIL),
            ...(receipts ? { receipt } : {}),
          }
        : null,
      worker,
      memory: memory === null ? null : Math.trunc(memory),
    });
  }

  const free = await host.diskFree();
  const runner = await cachedVersion(runnerLayout(manifest).root);

  return {
    install: host.install,
    diskFree: free === null ? null : Math.trunc(free),
    runner,
    slots: seen,
  };
};

/**
 * Fetches a runner archive into the cache in the background, noting how it
 * ended.
 *
 * @param {ReconcilerDeps} deps - The host
 * @param {{ root: string, download: RunnerDownload, state: { done: boolean,
 * error: string | null }, log: Logger }} job - Where, what, its state and
 * the log
 * @returns {Promise<void>}
 */
const fetchRunner = async (deps, { root, download, state, log }) => {
  try {
    if (!deps.host.installRunner) {
      throw unavailable('this node cannot fetch runners');
    }

    await deps.host.installRunner(root, download);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    state.error = cutText(message, MAX_ERROR);
    log.warn({ err: error }, 'fetching the GitHub runner failed');
  } finally {
    state.done = true;
  }
};

/**
 * The `ci.release` handler: fetches the runner the primary found on GitHub
 * for this node from the actions/runner release, in the background and one
 * at a time, whatever the primary asks for meanwhile; the primary asks again
 * until it is in the cache.
 *
 * @param {ModuleContext} ctx - The node's module context
 * @param {Logger} log - The log
 * @returns {(release: { version: string, filename: string,
 * sha256: string }) => Promise<object>} The handler: the cached version,
 * and whether it still fetches or why it failed
 */
const releaseOp = (ctx, log) => {
  /** @type {{ version: string, done: boolean, error: string | null } | null} */
  let fetching = null;

  /**
   * Answers one ask.
   *
   * @param {{ version: string, filename: string, sha256: string }} release
   * - The version, its archive and its checksum
   * @returns {Promise<object>} The cached version, and whether it still
   * fetches or why it failed
   */
  return async release => {
    const { deps, manifest } = await githubInstalled(ctx);
    const download = pinnedDownload(release, githubInstall(manifest).arch);
    const root = runnerLayout(manifest).root;
    const current = await cachedVersion(root);

    if (current === download.version) {
      return { version: current, pending: false, error: null };
    }

    if (fetching?.done) {
      const ended = fetching;

      fetching = null;

      if (ended.error && ended.version === download.version) {
        // Reported once; the next ask tries again.
        return { version: current, pending: false, error: ended.error };
      }
      // Otherwise it ended without this version in the cache: fetch it.
    }

    if (!fetching) {
      const state = { version: download.version, done: false, error: null };

      fetching = state;
      void fetchRunner(deps, { root, download, state, log });
    }

    return { version: current, pending: true, error: null };
  };
};

/**
 * The answers a satellite gives a primary that drives GitHub Actions slots
 * on it. The primary holds the GitHub credential and mints each runner's
 * single-use registration; this node only reports its slots, hands one
 * start at a time to root for a slot user, and starts and stops the units
 * root installed. Every parameter was checked against `OP_PARAMS` already.
 *
 * @param {ModuleContext} ctx - The node's module context
 * @returns {Record<string, (params: any) => Promise<unknown>>} The handlers
 */
export const nodeCiOps = ctx => {
  const log = ctx.log.child({ component: 'runners' });
  /** @type {{ passId: string, answer: Promise<object> } | null} */
  let last = null;
  /** @type {Map<string, Promise<{ started: true, cleanupBefore?: string | null }>>} */
  const starts = new Map();

  /**
   * One start, from the start file to the unit. The start's id is kept
   * next to the start file, so a start resent after this daemon restarted
   * is answered as done, not refused because its runner now runs.
   *
   * @param {number} n - The slot
   * @param {CiStart} start - Its start
   * @param {string} startId - The primary's id for it
   * @returns {Promise<{ started: true, cleanupBefore?: string | null }>} The answer
   */
  const startSlot = async (n, start, startId) => {
    const { deps, manifest } = await githubInstalled(ctx);

    requireCiSlot(manifest, n);

    const marker = startMarker(manifest, n);
    const lastStart = await readTextFile(marker, { maxBytes: 256 });

    if (lastStart?.trim() !== startId) {
      const before = await startCiSlot(deps, {
        manifest,
        n,
        start,
        log,
        marker: { path: marker, id: startId },
      });

      if (before !== undefined && startId.startsWith(CI_RECEIPT_CALL_PREFIX)) {
        return { started: true, cleanupBefore: before };
      }
    }

    return { started: true };
  };

  return {
    /**
     * The slots, for one pass; a resent call gets the same answer.
     *
     * @param {{ passId: string, slots: number[] }} params - The pass and
     * the pool's slots
     * @returns {Promise<object>} The observation
     */
    async 'ci.observe'({ passId, slots }) {
      if (last?.passId !== passId) {
        last = {
          passId,
          answer: observe(ctx, {
            slots,
            log,
            receipts: passId.startsWith(CI_RECEIPT_CALL_PREFIX),
          }),
        };
      }

      const answer = await last.answer;

      return answer;
    },

    /**
     * Starts a slot with the registration the primary minted for it. The
     * config is written only to the start file root takes, never logged.
     *
     * @param {{ slot: number, startId: string } & CiStart} params - The
     * slot, the primary's id for this start, and the start
     * @returns {Promise<{ started: true, cleanupBefore?: string | null }>} The answer
     */
    async 'ci.start'({ slot, startId, ...start }) {
      let started = starts.get(startId);

      if (!started) {
        started = startSlot(slot, start, startId);
        starts.set(startId, started);

        for (const id of [...starts.keys()].slice(0, -CI_STARTS_KEPT)) {
          starts.delete(id);
        }
      }

      const answer = await started;

      return answer;
    },

    /**
     * Stops a slot's unit; root's cleanup runs after it.
     *
     * @param {{ slot: number }} params - The slot
     * @returns {Promise<{ stopped: true }>} The answer
     */
    async 'ci.stop'({ slot }) {
      const { deps, manifest } = await githubInstalled(ctx);

      requireCiSlot(manifest, slot);
      await deps.driver.stop(ciUnit(slot));

      return { stopped: true };
    },

    'ci.release': releaseOp(ctx, log),
  };
};
