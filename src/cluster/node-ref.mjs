import { notFound } from '#core/errors.mjs';

/** @import { NodeInfo } from '#services/types.d.ts' */
/** @import { ModuleContext } from '#src/types.d.ts' */

/**
 * A node by id, or by name for humans and the orchestrator.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {string} ref - The node id or name
 * @returns {Promise<NodeInfo>} The node
 */
export const nodeByRef = async (ctx, ref) => {
  const nodes = await ctx.services.nodes.list();
  const node = nodes.find(one => one.id === ref || one.name === ref);

  if (!node) {
    throw notFound(`node ${ref} not found`);
  }

  return node;
};
