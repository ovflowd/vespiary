/** What Start shows before it queues: whoever starts a task vouches for it. */

import { showUnseen } from '#core/text.mjs';

import { quotedWords } from '../issues/references.mjs';
import { view } from './views.mjs';

/** @import { TaskDeps, TaskIssue, TaskStartPreview } from './types.d.ts' */

/**
 * The issue's words as the job would be given them now.
 *
 * @param {TaskDeps} deps - The projects and Git hosts
 * @param {string} projectId - The task's project
 * @param {TaskIssue} issue - Its issue
 * @returns {Promise<TaskStartPreview['written']>} Them, or null when the host
 * does not give them
 */
const written = async ({ issues, projects }, projectId, { url }) => {
  const project = await projects.get(projectId);

  try {
    const item = await issues.lookup([projectId], url, project);

    if (item?.kind !== 'issue') {
      return null;
    }

    const { title, body } = quotedWords(item);
    // Read after the words: an editor of them is on record by now.
    const { outside } = await issues.itemWriters(item);

    return { title: showUnseen(title), body: showUnseen(body), outside };
  } catch {
    // Start goes on: a job that gets no words of its issue changes nothing.
    return null;
  }
};

/**
 * @param {TaskDeps} deps - The store, projects, settings and Git hosts
 * @param {string} id - The task
 * @returns {Promise<TaskStartPreview>} Its words, with what nobody would see
 * written out, for a task from an issue the issue's, and for another the issue
 * linked to it
 */
export const startPreview = async (deps, id) => {
  const task = await view(deps, id);
  const { projectId, revision, startable, title, body } = task;
  const issue = task.fromIssue ? task.issue : null;
  const link = task.fromIssue ? null : task.issue;
  const shown = {
    ...(task.issueLink && { issueLink: task.issueLink }),
    revision,
    startable,
    title: showUnseen(title),
    body: showUnseen(body),
    linked: link && { key: link.key, url: showUnseen(link.url) },
  };

  if (!issue) {
    return { ...shown, issue: null, written: null };
  }

  const words = await written(deps, projectId, issue);

  return {
    ...shown,
    issue: { key: issue.key, url: issue.url },
    written: words,
  };
};
