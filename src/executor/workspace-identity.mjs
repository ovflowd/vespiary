import { repositoryIdentity } from './publish.mjs';
import { pinnedEnv } from './workspace-context.mjs';

/** @import { Project } from '#services/types.d.ts' */
/** @import { ExecutorRuntime, Workspace } from './types.d.ts' */

/**
 * Which repository a job's work belongs to.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {Project} project - The job's project
 * @param {Workspace} workspace - Its checkout
 * @returns {Promise<string | null>} The fingerprint
 */
export const identityOf = (runtime, project, workspace) => {
  const env = runtime.gitEnvironment;

  return repositoryIdentity(project, {
    cwd: workspace.root,
    env: runtime.isolated ? pinnedEnv(workspace, env) : env,
  });
};
