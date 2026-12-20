/** @param {any[]} reports - Update reports from every node */
export function installedAgents(reports) {
  return reports.flatMap(node =>
    (node.report?.items ?? [])
      .filter(
        (/** @type {any} */ item) => item.kind === 'agent' && item.installed
      )
      .map((/** @type {any} */ item) => ({
        id: item.id,
        name: item.label,
        icon: item.id.slice(6),
        category: 'agent',
        node: node.id,
        status: 'ok',
        update: item.state === 'outdated',
        description: node.name,
        tags: ['Agent CLI'],
        meta:
          item.state === 'outdated'
            ? `${item.installed} → ${item.latest} · Update available`
            : item.installed,
        destination:
          item.state === 'outdated' ? '/updates' : '/integrations/agents',
      }))
  );
}

/** GitHub pools already have full integration cards.
 * @param {any[]} pools - Configured runner pools */
export function runnerCards(pools) {
  return pools
    .filter(pool => pool.kind !== 'github')
    .map(pool => ({
      id: pool.id,
      name: pool.name,
      icon: pool.kind,
      category: 'ci',
      node: pool.nodeId,
      status: pool.enabled === false ? 'disabled' : 'ok',
      description: pool.nodeId,
      tags: [pool.kind],
      meta: pool.status?.state ?? pool.desired,
      destination: '/integrations/runners',
    }));
}

/** @param {any[]} nodes - Runtime nodes
 * @param {any[]} reports - Update nodes */
export function inventoryNodes(nodes, reports) {
  const all = new Map(reports.map(node => [node.id, { node }]));
  for (const entry of nodes) {
    all.set(entry.node.id, entry);
  }
  return [...all.values()];
}
