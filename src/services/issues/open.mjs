import { conflict } from '#core/errors.mjs';

/** @import { Project } from '../types.d.ts' */
/** @import { IssueDeps, IssueProvider } from './types.d.ts' */

/**
 * @param {IssueDeps} deps - Issue services
 * @param {Project} project - Whose repository
 * @param {{ q: string, page: number }} query - Search text and page
 * @returns {ReturnType<IssueProvider['listOpen']>} A page of its open issues
 * @throws `E_CONFLICT` without a Git account that can list them
 */
export const open = async ({ provider }, project, query) => {
  const adapter = await provider(project);

  if (!adapter) {
    throw conflict(
      `Connect a Git account to ${project.name} to list its issues.`
    );
  }

  return adapter.listOpen(query);
};
