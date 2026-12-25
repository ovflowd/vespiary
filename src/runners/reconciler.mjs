import { reconcilePool } from '#runners/claude/reconciler.mjs';
import { NOT_INSTALLED } from '#runners/claude/status.mjs';
import { reconcileCodexPool } from '#runners/codex/reconciler.mjs';
import { sweepCodexInstances } from '#runners/codex/reset.mjs';
import { createGithubReconciler } from '#runners/github/reconcile.mjs';
import { findKind } from '#runners/kinds.mjs';

export { poolState } from '#runners/claude/status.mjs';

/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { CodexManifest, ReconcilerDeps, RunnerManifest, RunnerPool, RunnersSettings } from '#runners/types.d.ts' */

/**
 * Reads a manifest; an unreadable one counts as none, with a warning when a
 * pool of this node needs it.
 *
 * @template T
 * @param {{ warn: (data: object, message: string) => void }} log - The log
 * @param {() => Promise<T | null>} read - Reads it
 * @param {boolean} needed - Whether any pool of this node uses it
 * @returns {Promise<T | null>} The manifest, or null
 */
const readOrWarn = async (log, read, needed) => {
  try {
    const manifest = await read();

    return manifest;
  } catch (error) {
    if (needed) {
      log.warn({ err: error }, 'runner manifest unreadable');
    }

    return null;
  }
};

/**
 * @typedef {{ manifest: RunnerManifest | null,
 * codexManifest: CodexManifest | null, settings: RunnersSettings,
 * ready: Set<number> }} TickInput
 */

/**
 * Reconciles this node's runner pools with systemd every tick: writes the
 * files the units and the hook read, starts and stops units toward the
 * desired state, mints each idle slot's MCP token, probes `/healthz`, and
 * stores the status. The daemon never owns runner processes, so a daemon
 * restart changes nothing for them.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {ReconcilerDeps} deps - systemd, probes, files and the manifest
 * @returns {{ tick: () => Promise<void>, satellites: () => Promise<void> }}
 * The reconciler: this node's pools, and the GitHub pools of the satellites
 * whose tunnels it holds
 */
export const createReconciler = (ctx, deps) => {
  const log = ctx.log.child({ component: 'runners' });
  // Codex instances whose reset failed (warned once), and whose reset was
  // started and not seen to end.
  const codexResets = { failed: new Set(), started: new Set() };

  const reconcileGithub = createGithubReconciler(ctx, deps, NOT_INSTALLED);

  /**
   * A Claude pool, from the shared install.
   *
   * @param {RunnerPool} pool - The pool
   * @param {TickInput} seen - What the tick read
   * @returns {Promise<void>}
   */
  const claude = (pool, { manifest }) =>
    reconcilePool(ctx, deps, pool, manifest);

  /**
   * A Codex pool, from its own install and the instances ready to use.
   *
   * @param {RunnerPool} pool - The pool
   * @param {TickInput} seen - What the tick read
   * @returns {Promise<void>}
   */
  const codex = (pool, { codexManifest, settings, ready }) =>
    reconcileCodexPool(ctx, deps, {
      pool,
      manifest: codexManifest,
      enabled: settings.codex.enabled,
      ready,
    });

  /**
   * A GitHub Actions pool, from the shared install.
   *
   * @param {RunnerPool} pool - The pool
   * @param {TickInput} seen - What the tick read
   * @returns {Promise<void>}
   */
  const github = (pool, { manifest }) => reconcileGithub.local(pool, manifest);

  /**
   * How each kind's pools are reconciled, by kind id.
   *
   * @type {Record<string, (pool: RunnerPool, seen: TickInput) => Promise<void>>}
   */
  const RECONCILERS = { claude, codex, github };

  /**
   * Reconciles every pool of this node once; one failing pool does not
   * stop the others.
   *
   * @returns {Promise<void>}
   */
  const tick = async () => {
    const pools = await ctx.services.runners.listPools({ nodeId: ctx.nodeId });
    const settings = await ctx.services.settings.get('runners');
    const codexPool =
      pools.find(pool => findKind(pool.kind)?.manifest === 'own') ?? null;
    // Read even with no Codex pool: a removed pool's instances still hold
    // its login until they are reset.
    const codexManifest = await readOrWarn(
      log,
      () => deps.readCodexManifest(settings.codex.manifest),
      codexPool !== null
    );
    /** @type {Set<number>} */
    let ready = new Set();

    if (codexManifest) {
      ready = await sweepCodexInstances(ctx, deps, {
        manifest: codexManifest,
        pool: codexPool,
        ...codexResets,
      });
    }

    if (pools.length === 0) {
      return;
    }

    let manifest = null;

    if (pools.some(pool => findKind(pool.kind)?.manifest === 'shared')) {
      manifest = await readOrWarn(
        log,
        () => deps.readManifest(settings.manifest),
        true
      );
    }

    const seen = { manifest, codexManifest, settings, ready };

    for (const pool of pools) {
      // A kind this Vespiary does not know is left to a member that does.
      if (!Object.hasOwn(RECONCILERS, pool.kind)) {
        continue;
      }

      try {
        await RECONCILERS[pool.kind](pool, seen);
      } catch (error) {
        log.warn({ err: error, pool: pool.name }, 'runner reconcile failed');
      }
    }
  };

  // Satellites' pools have a timer of their own: a slow or unreachable
  // satellite must never hold up this node's pools, alerts or approvals.
  return { tick, satellites: reconcileGithub.satellites };
};
