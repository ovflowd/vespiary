import { adapters } from '#src/githosts/adapters.mjs';

import { urlFor } from './forge-items.mjs';
import { validRepo } from './references.mjs';

/** @import { IssueDeps, IssueRepository } from './types.d.ts' */
/** @typedef {{ key: string, url: string }} Reference */

/**
 * A project may have moved since the task was written. Never send somebody
 * to the same number in another repository.
 *
 * @param {IssueRepository} repo - Current account and repository
 * @param {string} project - Project name
 * @param {Reference} issue - Saved issue
 * @returns {TaskIssueLink | null} Its link when the repository still matches
 */
export const taskLink = (repo, project, { key, url }) => {
  if (!/^[1-9]\d{0,14}$/.test(key) || !validRepo(repo.path)) {
    return null;
  }
  const address = urlFor(repo, 'issue', key);
  const { label, mark } = adapters[repo.host];

  return address === url ? { key, url: address, project, label, mark } : null;
};

/** @typedef {{ key: string, url: string, project: string, label: string, mark: string }} TaskIssueLink */

/**
 * Resolve each project's local account once per page, without asking the host.
 * Older tasks saved only the address, repository path and number.
 *
 * @param {IssueDeps} deps - Projects and configured Git hosts
 * @param {{projectId:string, issue:Reference|null}[]} tasks - Tasks in display order
 * @returns {Promise<(TaskIssueLink | null)[]>} Their links in the same order
 */
export const taskLinks = async ({ projects, provider }, tasks) => {
  /** @type {Map<string, {repo:IssueRepository, name:string}>} */
  const sources = new Map();
  const ids = new Set(
    tasks.filter(task => task.issue).map(task => task.projectId)
  );

  for (const id of ids) {
    try {
      const project = await projects.get(id);
      const adapter = await provider(project);
      if (adapter) {
        sources.set(id, { repo: adapter.repo, name: project.name });
      }
    } catch {
      // A disconnected account must not make the board unreadable.
    }
  }

  return tasks.map(({ projectId, issue }) => {
    const source = sources.get(projectId);
    return source && issue ? taskLink(source.repo, source.name, issue) : null;
  });
};
