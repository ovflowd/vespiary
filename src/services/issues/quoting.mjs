/**
 * What jobs are given of their linked issues, and whose words that is.
 */

import { keepWriters } from '../tasks/words.mjs';
import { writtenBy } from './outside.mjs';
import { issueContext } from './references.mjs';
import { appliesTo } from './writes.mjs';

/** @import { Job, Project } from '../types.d.ts' */
/** @import { Written } from './outside.mjs' */
/**
 * @import {
 *   IssueDeps,
 *   IssueItem,
 *   IssueRepository,
 *   IssueSummary,
 *   JobLinks,
 * } from './types.d.ts'
 */

/**
 * The links whose words a job is given.
 *
 * @param {JobLinks | null | undefined} links - The job's
 * @param {Project} project - Its project
 * @param {IssueRepository} repo - The project's repository now
 * @returns {IssueSummary[]} Issues of that repository, at most five
 */
const quoted = (links, project, repo) =>
  (links?.issues ?? [])
    .filter(item => item.projectId === project.id && item.kind === 'issue')
    .slice(0, 5)
    .filter(item => appliesTo(repo, item));

/**
 * Refresh context in the job's own project only, with the current connection.
 * Who wrote what it quotes is noted on the job first.
 * @param {IssueDeps} deps - Issue services
 * @param {Job} job - Job starting
 * @param {Project} project - Current project
 * @returns {Promise<string>} The context for the prompt, empty when there is
 * none
 */
export const context = async (deps, job, project) => {
  if (!job.links?.issues.length) {
    return '';
  }
  const adapter = await deps.provider(project);
  if (!adapter) {
    return '';
  }
  const results = await Promise.allSettled(
    quoted(job.links, project, adapter.repo).map(item =>
      adapter.read('issue', item.key)
    )
  );
  const items = results.flatMap(result =>
    result.status === 'fulfilled' && result.value?.kind === 'issue'
      ? [result.value]
      : []
  );
  if (items.length === 0) {
    return '';
  }
  // Read after the words: an editor of them is on record by now.
  const written = await writtenBy(deps, adapter, items);
  await keepWriters(deps, job.id, written);
  // A job of a task added from an issue has nothing else that says what to do.
  const text =
    job.metadata.issueTask === true || job.metadata.issueRead === true;
  return issueContext(
    items.map(item => ({
      ...item,
      body: text ? item.body : '',
      comments: [],
    }))
  );
};

/**
 * Whose words a new job's linked issues hold.
 * @param {IssueDeps} deps - Issue services
 * @param {JobLinks | null} links - The job's links
 * @param {Project} project - Its project
 * @returns {Promise<Written | null>} Null when it is given the words of none
 */
export const linkedWriters = async (deps, links, project) => {
  if (!links?.issues.length) {
    return null;
  }
  const adapter = await deps.provider(project);
  if (!adapter) {
    return null;
  }
  const items = quoted(links, project, adapter.repo);
  return items.length ? writtenBy(deps, adapter, items) : null;
};

/**
 * Whose words a looked up issue or pull request holds.
 * @param {IssueDeps} deps - Issue services
 * @param {Pick<IssueItem, 'projectId' | 'kind' | 'key'>} item - The resource
 * @returns {Promise<Written>} Outside unless proven otherwise
 */
export const itemWriters = async (deps, item) => {
  const project = await deps.projects.get(item.projectId);
  const adapter = await deps.provider(project);
  return adapter
    ? writtenBy(deps, adapter, [item])
    : { outside: true, people: [] };
};
