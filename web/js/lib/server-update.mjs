/** @typedef {{name:string,policy?:string}} Tool */

/** Preview the same declaration the owner will be asked to approve.
 * @param {any} installed - Current catalog entry
 * @param {string} hub - Selected publisher index
 * @param {any} publication - Verified server declaration
 * @returns {{ changes: string[]; server: any }} The updated server record and the descriptions of its changed settings.
 */
export function serverUpdate(installed, hub, publication) {
  const prior = installed.server;
  const changes = [];
  if (installed.hub !== hub || prior.publisher !== publication.publisher) {
    changes.push('The source or publisher changes.');
  }
  for (const field of ['transport', 'command', 'args', 'env', 'url']) {
    if (JSON.stringify(prior[field]) !== JSON.stringify(publication[field])) {
      changes.push(`The publication replaces the saved ${field} setting.`);
    }
  }
  /** @type {Map<string, Tool>} */
  const previous = new Map(
    prior.tools.map((/** @type {Tool} */ tool) => [tool.name, tool])
  );
  const tools = publication.tools.map((/** @type {Tool} */ tool) => {
    const saved = previous.get(tool.name);
    if (!saved) {
      changes.push(`New tool: ${tool.name}.`);
      return tool;
    }
    previous.delete(tool.name);
    return { ...tool, policy: saved.policy };
  });
  for (const tool of previous.values()) {
    changes.push(
      `Removed tool: ${tool.name}. Its policy cannot be carried over.`
    );
  }
  return {
    changes,
    server: {
      ...publication,
      tools,
      policy: prior.policy,
      global: prior.global,
      projects: prior.projects,
      jobs: prior.jobs,
    },
  };
}
