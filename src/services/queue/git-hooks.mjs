import { effectivePolicy } from '#git/policy.mjs';

import { pushesBranches } from '../project-model.mjs';

/** @import { NodeInfo, QueueDeps } from '../types.d.ts' */

/**
 * The projects whose writing jobs run Git hooks before the push, which only a
 * node with a separate agent user can do.
 *
 * @param {Pick<QueueDeps, 'settings' | 'projects'>} deps - The services
 * @param {NodeInfo['role']} role - How the node takes part in the cluster
 * @returns {Promise<string[]>} Their ids
 */
export const hookProjects = async ({ settings, projects }, role) => {
  const defaults = await settings.get('gitPolicy');
  const all = await projects.list();

  return all
    .filter(project => {
      const policy = effectivePolicy(defaults, project.providerOverrides);

      return (
        (policy.prePush.length > 0 || policy.repoPrePush) &&
        pushesBranches(project, role)
      );
    })
    .map(project => project.id);
};
