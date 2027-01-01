import { unavailable } from '#core/errors.mjs';

import { KV_NAMESPACE } from './constants.mjs';

/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { JanitorReport } from './types.d.ts' */

/**
 * @typedef {(request: { apply: boolean, full: boolean, scheduled?: boolean }) => Promise<JanitorReport>}
 * RunPass
 */

/**
 * @typedef {object} RegisteredJanitor
 * @property {RunPass} run - Runs one pass, refusing while one runs
 * @property {Map<string, Promise<JanitorReport>>} runs - Recent passes the
 * primary asked for, by its run id
 */

/** How many of the primary's runs a node remembers, for resent calls. */
const REMEMBERED_RUNS = 16;

/** @type {WeakMap<ModuleContext['config'], RegisteredJanitor>} */
const janitors = new WeakMap();

/**
 * Makes this daemon's janitor reachable from outside its module, so the
 * primary can run it over the node's tunnel.
 *
 * @param {Pick<ModuleContext, 'config'>} ctx - The daemon's configuration
 * @param {RunPass} run - Runs one pass
 * @returns {void}
 */
export const registerJanitor = (ctx, run) => {
  janitors.set(ctx.config, { run, runs: new Map() });
};

/**
 * Cleans up now rather than at the next scheduled pass, as when the node stops
 * leasing for lack of room. A pass that runs already does it.
 *
 * @param {Pick<ModuleContext, 'config'>} ctx - The daemon's configuration
 * @returns {Promise<void>}
 */
export const cleanUpNow = async ctx => {
  const janitor = janitors.get(ctx.config);
  // The pass logs its own failure.
  await janitor
    ?.run({ apply: true, full: false, scheduled: true })
    .catch(() => {});
};

/**
 * Runs the pass the primary asked for once. A call resent after the tunnel
 * dropped carries the same id and gets the first call's pass, so a pass is
 * never run twice for one click.
 *
 * @param {Pick<ModuleContext, 'config'>} ctx - The daemon's configuration
 * @param {string} runId - The primary's id for the pass
 * @param {{ apply: boolean, full: boolean }} request - Apply or dry run,
 * forced full or not
 * @returns {Promise<JanitorReport>} The pass's report
 */
export const runOnce = (ctx, runId, request) => {
  const janitor = janitors.get(ctx.config);

  if (!janitor) {
    return Promise.reject(unavailable('the janitor does not run on this node'));
  }

  const known = janitor.runs.get(runId);

  if (known) {
    return known;
  }

  const pass = janitor.run(request);

  janitor.runs.set(runId, pass);

  if (janitor.runs.size > REMEMBERED_RUNS) {
    const [oldest] = janitor.runs.keys();

    janitor.runs.delete(/** @type {string} */ (oldest));
  }

  return pass;
};

/**
 * This node's last janitor report, from its own store.
 *
 * @param {Pick<ModuleContext, 'services' | 'nodeId'>} ctx - The module
 * context
 * @param {string} [nodeId] - Another node sharing the store, else this one
 * @returns {Promise<JanitorReport | null>} The report, or null before the
 * first pass
 */
export const storedReport = async (ctx, nodeId = ctx.nodeId) => {
  const report = await ctx.services.kv.get(KV_NAMESPACE, `report:${nodeId}`);

  return report ?? null;
};

/**
 * What a node answers its primary about its janitor, over its tunnel.
 *
 * @param {ModuleContext} ctx - The node's module context
 * @returns {Record<'janitor.report' | 'janitor.run', (params: any) => Promise<object>>}
 * The handlers
 */
export const nodeJanitorOps = ctx => ({
  /**
   * The node's last pass.
   *
   * @returns {Promise<object>} The report, or null
   */
  async 'janitor.report'() {
    const report = await storedReport(ctx);

    return { report };
  },

  /**
   * A pass the primary asked for.
   *
   * @param {{ runId: string, apply: boolean, full: boolean }} params - The
   * primary's id for it, and what to do
   * @returns {Promise<object>} The report
   */
  async 'janitor.run'(params) {
    const report = await runOnce(ctx, params.runId, {
      apply: params.apply,
      full: params.full,
    });

    return { report };
  },
});
