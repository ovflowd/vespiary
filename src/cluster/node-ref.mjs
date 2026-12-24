import { notFound } from '#core/errors.mjs';
import { matchNode } from '#core/node-name.mjs';

/** @import { NodeInfo } from '#services/types.d.ts' */
/** @import { ModuleContext } from '#src/types.d.ts' */

/**
 * A node by id, or by name for humans and the orchestrator. The id wins: a
 * node picks its own name, which could be another node's id.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {string} ref - The node id or name
 * @returns {Promise<NodeInfo>} The node
 */
export const nodeByRef = async (ctx, ref) => {
  const nodes = await ctx.services.nodes.list();
  const node = matchNode(nodes, ref);

  if (!node) {
    throw notFound(`node ${ref} not found`);
  }

  return node;
};
