import { getTunnelHub } from '#cluster/tunnel/hub.mjs';
import { isVespiaryError, unavailable, VespiaryError } from '#core/errors.mjs';

import { safeText } from './login-output.mjs';

/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { LoginAnswer, LoginCall } from './primary-logins.mjs' */

/** Codes a step of a sign-in fails with. */
const STEP_ERRORS = new Set([
  'E_CONFLICT',
  'E_INVALID',
  'E_NOT_FOUND',
  'E_UNAVAILABLE',
]);

/**
 * Asks a node for one step of a sign-in.
 *
 * @param {ModuleContext} ctx - The primary's module context
 * @param {{ id: string, name: string }} node - The node
 * @param {LoginCall} call - The step
 * @returns {Promise<LoginAnswer>} The node's answer
 */
export const ask = async (ctx, node, call) => {
  const hub = getTunnelHub(ctx);

  if (!hub) {
    throw unavailable('this node holds no tunnels: ask the primary');
  }

  try {
    return await hub.call(node.id, 'account.login', call);
  } catch (error) {
    if (!isVespiaryError(error)) {
      throw error;
    }

    const { running } = /** @type {{ running?: unknown }} */ (
      error.details ?? {}
    );

    throw new VespiaryError(
      // Any other would speak of the caller, such as a sign-out here.
      STEP_ERRORS.has(error.code) ? error.code : 'E_UNAVAILABLE',
      `${node.name}: ${safeText(error.message)}`,
      { details: running === true ? { running } : undefined, cause: error }
    );
  }
};

/**
 * Stops a sign-in nobody will follow. Where the node does not hear it, the
 * sign-in ends by itself.
 *
 * @param {ModuleContext} ctx - The primary's module context
 * @param {{ id: string, name: string }} node - The node
 * @param {string} session - The sign-in
 * @returns {Promise<void>}
 */
export const stopQuietly = async (ctx, node, session) => {
  try {
    await ask(ctx, node, { action: 'cancel', session });
  } catch (error) {
    ctx.log.debug({ err: error, nodeId: node.id }, 'sign-in not stopped');
  }
};
