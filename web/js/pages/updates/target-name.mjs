/**
 * What an update installs, by the name its row has.
 *
 * @param {any} node - The node row of GET /updates
 * @param {string} target - The component, e.g. `agent:claude`
 * @returns {string} e.g. `Claude Code`, or the id when it is not listed
 */
export const targetName = (node, target) =>
  node.report?.items.find((/** @type {any} */ item) => item.id === target)
    ?.label ?? target;
