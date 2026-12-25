import { sqlList, textSearch } from '#store/sql.mjs';

/** @import { SqlCondition } from './types.d.ts' */

/** The columns a job search looks in. */
const JOB_SEARCH_COLUMNS = ['title', 'prompt', 'id', 'branch'];

/**
 * A condition keeping jobs whose title, prompt, id or branch contains `text`,
 * as `textSearch` matches it.
 *
 * @param {string | undefined} text - The search text
 * @returns {SqlCondition} The condition, or nothing to check for no text
 */
export const jobSearch = text => textSearch(JOB_SEARCH_COLUMNS, text);

/**
 * A condition keeping rows whose job belongs to one of `projectIds`, as
 * `inProjects` does; a row of no job belongs to no project.
 *
 * @param {string} column - The job id column
 * @param {readonly string[] | null | undefined} projectIds - The projects
 * @returns {SqlCondition} The condition, or nothing to check
 */
export const jobInProjects = (column, projectIds) => {
  if (!projectIds) {
    return null;
  }

  return projectIds.length > 0
    ? [
        `${column} IN (SELECT id FROM jobs WHERE project_id IN ${sqlList(projectIds)})`,
        ...projectIds,
      ]
    : ['1 = 0'];
};
