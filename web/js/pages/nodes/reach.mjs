/**
 * Why the node serving the dashboard cannot ask another node something right
 * now, or null when it can: itself directly, a satellite over its tunnel.
 * Members share the store but hold no tunnels to each other, and a node that
 * predates an op does not announce it (`tunnel.ops`), so the primary never
 * sends it one.
 *
 * @param {any} node - A /cluster/status entry
 * @param {string | undefined} selfId - The node serving the dashboard
 * @param {string | null} [op] - An op newer than the tunnel itself, such as
 * `janitor.run`, which the node must have announced
 * @param {string} [what] - What needs the op, such as `Housekeeping`
 * @returns {string | null} The reason, for people
 */
export const unreachable = (node, selfId, op = null, what = 'this') => {
  if (node.id === selfId) {
    return null;
  }

  if (node.role !== 'satellite') {
    return `${node.name} is a member of the cluster. Open its own dashboard or use the CLI on it.`;
  }

  if (!node.tunnel) {
    return `This node holds no tunnels. Open the primary's dashboard to reach ${node.name}.`;
  }

  if (!node.tunnel.connected) {
    return `${node.name} is offline because its tunnel to this node is down. You can reach it again once it reconnects.`;
  }

  if (op && !node.tunnel.ops?.includes(op)) {
    return `${node.name} runs Vespiary ${node.version}, too old for ${what} from here. Update Vespiary on it.`;
  }

  return null;
};
