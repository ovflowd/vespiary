import { hasErrorCode } from '#core/errors.mjs';
import { seesProject } from '#services/read-scope.mjs';

import { lineExcerpt } from './approval-text.mjs';
import {
  jobProjectScope,
  mayChangeJobs,
  queueProjectScope,
  queueReplyNeeds,
} from './command-access.mjs';
import { CommandError } from './command-errors.mjs';
import { MIN_JOB_ID_CHARS, RECENT_JOBS_SCANNED } from './constants.mjs';
import { shortId } from './format.mjs';

/** @import { Job, Services } from '#services/types.d.ts' */
/** @import { CommandContext } from './types.d.ts' */

/**
 * Renders a job as one list line.
 *
 * @param {Job} job - The job
 * @returns {string} "- `id` `title` _(state, pN)_"
 */
export const jobLine = job =>
  `- \`${shortId(job.id)}\` ${lineExcerpt(job.title, 70)} _(${job.state}, p${job.priority})_`;

/**
 * Finds the jobs whose id ends or starts with `wanted` (with or without the
 * `j_` prefix), among the most recent ones.
 *
 * @param {Services} services - Jobs access
 * @param {string} wanted - Part of a job id, lower case
 * @param {string[] | null} projectIds - Visible projects
 * @returns {Promise<Job[]>} The matching jobs
 */
const jobsMatching = async (services, wanted, projectIds) => {
  const recent = await services.jobs.list({
    projectIds,
    limit: RECENT_JOBS_SCANNED,
  });

  return recent.filter(
    job =>
      job.id.endsWith(wanted) ||
      job.id.startsWith(wanted) ||
      job.id.slice(2).startsWith(wanted)
  );
};

/**
 * Accepts a full job id, or a unique prefix or suffix of one (chat shows the
 * last 6 characters).
 *
 * @param {Services} services - Jobs access
 * @param {string | undefined} arg - What the person typed
 * @param {string[] | null} projectIds - Visible projects
 * @returns {Promise<Job>} The one job it names
 * @throws {CommandError} When it names no job or several
 */
export const resolveJob = async (services, arg, projectIds) => {
  if (!arg) {
    throw new CommandError('Which job? Give its id.');
  }

  const wanted = arg.replaceAll(/^`|`$/g, '').toLowerCase();

  try {
    const job = await services.jobs.get(wanted);
    if (seesProject(projectIds, job.projectId)) {
      return job;
    }
  } catch (error) {
    if (!hasErrorCode(error, 'E_NOT_FOUND')) {
      throw error;
    }
  }

  if (wanted.length < MIN_JOB_ID_CHARS) {
    throw new CommandError(
      `No job \`${wanted}\` (use at least ${MIN_JOB_ID_CHARS} characters of its id).`
    );
  }

  const matches = await jobsMatching(services, wanted, projectIds);
  const [only] = matches;

  if (matches.length === 1 && only) {
    return only;
  }

  if (matches.length === 0) {
    throw new CommandError(`No job \`${wanted}\`.`);
  }

  throw new CommandError(
    `\`${wanted}\` matches ${matches.length} jobs; give more of the id.`
  );
};

/**
 * Resolves a job a queue command changes, refusing one in a project where the
 * person may neither queue nor operate.
 *
 * @param {CommandContext} ctx - Who runs it
 * @param {string | undefined} arg - What the person typed
 * @returns {Promise<Job>} The job
 * @throws {CommandError} When it names no job or a job out of their reach
 */
export const resolveQueueJob = async (ctx, arg) => {
  const readable = await jobProjectScope(ctx, true);
  const projectIds = readable ?? [];
  const own = await queueProjectScope(ctx);
  ctx.visibility.requiredProjects = projectIds;
  // Someone who only looks in some projects may still be told why a job there
  // stays as it is, which an answer that needs `queue` would not reach them.
  if (own.length < projectIds.length) {
    ctx.visibility.requiredPermission = 'job.view';
  }
  const job = await resolveJob(ctx.services, arg, projectIds);
  ctx.visibility.projectId = job.projectId;
  delete ctx.visibility.requiredProjects;
  const project = await ctx.services.projects.get(job.projectId);

  if (!mayChangeJobs(ctx.person, { project })) {
    throw new CommandError(`You may not change jobs of ${project.name}.`);
  }

  ctx.visibility.requiredPermission = queueReplyNeeds(ctx.person);

  return job;
};
