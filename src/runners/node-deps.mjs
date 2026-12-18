import { unavailable } from '#core/errors.mjs';

/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { ReconcilerDeps } from './types.d.ts' */

/** The runners module's collaborators, by daemon. */
const registry = new WeakMap();

/**
 * Records the collaborators the runners module started with, so the calls
 * a primary makes over this node's tunnel drive the same systemd, files and
 * host as its reconciler would.
 *
 * @param {Pick<ModuleContext, 'config'>} ctx - The daemon's context
 * @param {ReconcilerDeps} deps - systemd, files, the host and the manifest
 * @returns {void}
 */
export const setNodeRunnerDeps = (ctx, deps) => {
  registry.set(ctx.config, deps);
};

/**
 * The collaborators of this daemon's runners module.
 *
 * @param {Pick<ModuleContext, 'config'>} ctx - The daemon's context
 * @returns {ReconcilerDeps} They
 */
export const nodeRunnerDeps = ctx => {
  const deps = registry.get(ctx.config);

  if (!deps) {
    throw unavailable('runners are not started on this node yet');
  }

  return deps;
};
