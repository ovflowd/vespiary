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

  // Never seen: it may poll over HTTPS on purpose, so it may not be offline.
  if (!node.tunnel.connected && node.tunnel.version === null) {
    return `${node.name} has no tunnel to this node, so it can't be reached from here.`;
  }

  if (!node.tunnel.connected) {
    return `${node.name} is offline because its tunnel to this node is down. You can reach it again once it reconnects.`;
  }

  if (op && !node.tunnel.ops?.includes(op)) {
    return `${node.name} runs Vespiary ${node.version}, too old for ${what} from here. Update Vespiary on it.`;
  }

  return null;
};

/**
 * Why a node's Housekeeping and Files cannot open from this dashboard right
 * now: a satellite that is offline or too old for its janitor, or a member's
 * files, which only its own dashboard reaches. A node without `files` still
 * opens Files, to show how to turn sharing on, and a member's last janitor
 * pass is in the store the members share.
 *
 * @param {any} node - A /cluster/status entry
 * @param {string | undefined} selfId - The node serving the dashboard
 * @returns {{ housekeeping: string | null, files: string | null }} The
 * reasons, null where it opens
 */
export const blockedActions = (node, selfId) => ({
  housekeeping:
    node.role === 'satellite'
      ? unreachable(node, selfId, 'janitor.report', 'Housekeeping')
      : null,
  files: (node.capabilities ?? []).includes('files')
    ? unreachable(node, selfId)
    : null,
});

/**
 * The badge a node's header shows when one of its actions cannot open from
 * this dashboard (see `blockedActions`), with why in its tooltip. A tunnel
 * that is down is the node's own state, which its card says.
 *
 * @param {any} node - A /cluster/status entry
 * @param {string | undefined} selfId - The node serving the dashboard
 * @returns {{ text: string, tone: 'warn' | 'neutral', detail: string } | null}
 * The badge, or null when every action opens
 */
export const reachBadge = (node, selfId) => {
  const blocked = blockedActions(node, selfId);
  const detail = blocked.housekeeping ?? blocked.files;
  if (!detail) {
    return null;
  }

  if (node.role !== 'satellite') {
    return { text: 'Own dashboard', tone: 'neutral', detail };
  }

  if (node.tunnel && !node.tunnel.connected) {
    return null;
  }

  return node.tunnel
    ? { text: 'Update needed', tone: 'warn', detail }
    : { text: 'Not reachable here', tone: 'neutral', detail };
};
