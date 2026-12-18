import { unavailable } from '#core/errors.mjs';

/** @import { VespiaryError } from '#core/errors.mjs' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { ModelManager } from './types.d.ts' */

/** @type {WeakMap<ModuleContext['config'], ModelManager>} */
const managers = new WeakMap();

/**
 * Makes this daemon's model manager reachable from outside the providers
 * module, so the primary can use it over the node's tunnel.
 *
 * @param {Pick<ModuleContext, 'config'>} ctx - The daemon's configuration
 * @param {ModelManager} manager - The manager
 * @returns {void}
 */
export const registerModelManager = (ctx, manager) => {
  managers.set(ctx.config, manager);
};

/**
 * This daemon's model manager.
 *
 * @param {Pick<ModuleContext, 'config'>} ctx - The daemon's configuration
 * @returns {ModelManager} The manager
 * @throws {VespiaryError} `E_UNAVAILABLE` before the providers module started
 */
export const modelManagerOf = ctx => {
  const manager = managers.get(ctx.config);

  if (!manager) {
    throw unavailable('local models are not managed on this node');
  }

  return manager;
};

/**
 * What a node answers its primary about its local models, over its tunnel.
 *
 * @param {ModuleContext} ctx - The node's module context
 * @returns {Record<'models.list' | 'models.pull' | 'models.remove', (params: any) => Promise<object>>}
 * The handlers
 */
export const nodeModelOps = ctx => ({
  /**
   * The node's models and pulls.
   *
   * @returns {Promise<object>} What it has
   */
  'models.list'() {
    return modelManagerOf(ctx).list();
  },

  /**
   * Starts a pull.
   *
   * @param {{ runtime: 'ollama' | 'mlx', model: string }} params - What to
   * pull
   * @returns {Promise<object>} The pull
   */
  'models.pull'(params) {
    return modelManagerOf(ctx).pull(params);
  },

  /**
   * Removes a model.
   *
   * @param {{ runtime: 'ollama' | 'mlx', model: string }} params - What to
   * remove
   * @returns {Promise<object>} Whether it was there
   */
  'models.remove'(params) {
    return modelManagerOf(ctx).remove(params);
  },
});
