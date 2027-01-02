/**
 * Tasks added from the open issues of their project's repository. Nothing is
 * written to the Git host.
 */

import { z } from 'zod';

import { conflict, invalid } from '#core/errors.mjs';
import { onOneLine } from '#core/text.mjs';
import { parseInput } from '#core/validation.mjs';
import { sqlList } from '#store/sql.mjs';

import { taskLink } from '../issues/task-links.mjs';
import { insert } from './write.mjs';

/** @import { Task } from '../issues/types.d.ts' */
/** @import { TaskIssueLink } from '../issues/task-links.mjs' */
/** @import { Row } from '#store/types.d.ts' */
/** @import { PlannedTask, TaskDeps, TaskWriter } from './types.d.ts' */

export const issueSearch = z.strictObject({
  project: z.string().min(1),
  q: z.string().trim().max(200).default(''),
  page: z.coerce.number().int().min(1).max(50).default(1),
});

export const taskImport = z.strictObject({
  project: z.string().min(1),
  issue: z.string().trim().min(1).max(500),
});

/**
 * @param {TaskDeps} deps - The store
 * @param {string} project - A project
 * @param {string[]} urls - Addresses of its issues
 * @returns {Promise<Row[]>} The tasks those have
 */
const tasksWith = async ({ store }, project, urls) => {
  if (urls.length === 0) {
    return [];
  }

  const rows = await store.all(
    `SELECT id, issue_url FROM tasks
     WHERE project_id = ? AND issue_url IN ${sqlList(urls)}`,
    [project, ...urls]
  );

  return rows;
};

/**
 * @param {TaskDeps} deps - The store, projects and issues
 * @param {z.input<typeof issueSearch>} input - The project, what to look for
 * and the page
 * @returns {Promise<{ issues: Record<string, unknown>[], page: number, more: boolean }>}
 * Open issues, each with the task it has
 */
export const openIssues = async (deps, input) => {
  const { project: name, q, page } = parseInput(issueSearch, input, 'search');
  const project = await deps.projects.get(name);
  const { issues, more } = await deps.issues.open(project, { q, page });
  const urls = issues.map(issue => issue.url);
  const rows = await tasksWith(deps, project.id, urls);
  const tasks = new Map(rows.map(row => [row.issue_url, String(row.id)]));

  return {
    issues: issues.map(issue => ({
      issueLink: taskLink(issue, project.name, issue),
      key: issue.key,
      url: issue.url,
      title: onOneLine(issue.title),
      labels: issue.labels,
      updatedAt: issue.updatedAt,
      taskId: tasks.get(issue.url) ?? null,
    })),
    page,
    more,
  };
};

/**
 * Adds the task of an open issue. Its title is the issue's, for the list only:
 * whoever adds it has not written a word of it.
 *
 * @param {TaskDeps} deps - The store, projects and issues
 * @param {z.input<typeof taskImport>} input - The project and the issue
 * @param {TaskWriter} writer - Who adds it
 * @returns {Promise<PlannedTask>} The stored task
 */
export const addIssue = async (deps, input, writer) => {
  const data = parseInput(taskImport, input, 'issue');
  const project = await deps.projects.get(data.project);
  const reference = data.issue.replace(/^(?=\d+$)/, '#');
  const item = await deps.issues.lookup([project.id], reference, project);

  if (item?.kind !== 'issue') {
    throw invalid(`${data.issue} is no issue of this project`);
  }

  if (item.state !== 'open') {
    throw conflict(`Issue #${item.key} is not open`);
  }

  const title = onOneLine(item.title);

  return insert(
    deps,
    {
      project: project.id,
      title: title.slice(0, 200) || `Issue #${item.key}`,
      body: '',
      issue: { url: item.url, key: item.key, path: item.path },
      fromIssue: true,
    },
    writer
  );
};

/**
 * @param {TaskDeps} deps - The store
 * @param {Task[]} page - Job-linked issues in readable projects
 * @returns {Promise<(Task & { issueLink: TaskIssueLink | null, taskId: string | null })[]>} The page with links to written tasks
 */
export const withTaskIds = async ({ store, issues }, page) => {
  if (!page.length) {
    return [];
  }
  const links = await store.all(
    `SELECT id, project_id, issue_url FROM tasks WHERE ${page.map(() => '(project_id = ? AND issue_url = ?)').join(' OR ')}`,
    page.flatMap(task => [task.projectId, task.url])
  );
  const ids = new Map(
    links.map(row => [`${row.project_id} ${row.issue_url}`, String(row.id)])
  );
  const addresses = await issues.taskLinks(
    page.map(task => ({ projectId: task.projectId, issue: task }))
  );
  return page.map((task, index) => ({
    issueLink: addresses[index],
    ...task,
    taskId: ids.get(`${task.projectId} ${task.url}`) ?? null,
  }));
};
