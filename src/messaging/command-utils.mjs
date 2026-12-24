import { can } from '#access/index.mjs';
import { hasErrorCode } from '#core/errors.mjs';
import { truncate } from '#core/text.mjs';
import { may } from '#services/permissions.mjs';
import { readableProjects, seesProject } from '#services/read-scope.mjs';

import { MIN_JOB_ID_CHARS, RECENT_JOBS_SCANNED } from './constants.mjs';
import { shortId } from './format.mjs';

/** @import { Job, Services } from '#services/types.d.ts' */
/** @import { CommandContext, CommandSpec } from './types.d.ts' */

/** A refusal or usage problem shown to the person as is. */
export class CommandError extends Error {}

/**
 * Renders a job as one list line.
 *
 * @param {Job} job - The job
 * @returns {string} "- `id` title _(state, pN)_"
 */
export const jobLine = job =>
  `- \`${shortId(job.id)}\` ${truncate(job.title, 70)} _(${job.state}, p${job.priority})_`;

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
 * Resolves a job a queue command changes, refusing one in a project the person
 * may not steer.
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

  if (!may(ctx.person, 'queue', { project })) {
    throw new CommandError(`You may not change jobs of ${project.name}.`);
  }

  ctx.visibility.requiredPermission = 'queue';

  return job;
};

/**
 * The projects whose queue a person may change, by id.
 * @param {CommandContext} ctx - Services and the person
 * @returns {Promise<string[]>} The projects
 */
export const queueProjectScope = async ({ services, person }) => {
  const projects = await services.projects.list();

  return projects
    .filter(project => may(person, 'queue', { project }))
    .map(project => project.id);
};

/**
 * Resolve projects for a chat command, capturing all current ids when an
 * aggregate answer needs its scope stored for history.
 * @param {CommandContext} ctx - Services and the reader
 * @param {boolean} [captureAll] - Resolve an unrestricted scope to ids
 * @returns {Promise<string[] | null>} The projects to query
 */
export const jobProjectScope = async (
  { services, person },
  captureAll = false
) => {
  const ids = await readableProjects(services.projects, person);
  if (ids !== null || !captureAll) {
    return ids;
  }
  const projects = await services.projects.list();
  return projects.map(project => project.id);
};

/**
 * Records a chat command's change in the audit log.
 *
 * @param {CommandContext} ctx - Who ran it, where
 * @param {string} action - Audit action
 * @param {string | null} target - What it changed
 * @param {Record<string, unknown>} [data] - Extra details
 * @returns {Promise<void>}
 */
export const auditCommand = async (ctx, action, target, data = {}) => {
  await ctx.services.audit.record({
    actor: `chat:${ctx.person.name}`,
    actorPersonId: ctx.person.id,
    via: ctx.platform,
    action,
    target,
    data: { channelId: ctx.channelId, ...data },
  });
};

/**
 * The actor a queue change is attributed to.
 *
 * @param {CommandContext} ctx - Who ran the command
 * @returns {{ by: string, personId?:string|null }} The actor field
 */
export const actorOf = ctx => ({
  by: `chat:${ctx.person.name}`,
  personId: ctx.person.id,
});

/**
 * Tells whether a person may run a command: by its permission when it names
 * one, else by its roles. A command that only shows jobs is for whoever may
 * see them, by any group of theirs.
 *
 * @param {CommandContext['person']} person - The person
 * @param {CommandSpec} spec - The command
 * @returns {boolean} True when they may
 */
export const mayRun = (person, spec) => {
  if (spec.replyPermission) {
    return can(person, spec.replyPermission);
  }

  return spec.permission
    ? may(person, spec.permission)
    : (spec.roles ?? []).some(role =>
        person.roles.includes(/** @type {any} */ (role))
      );
};

/**
 * Why a person may not run a command.
 *
 * @param {string} name - The command, without the slash
 * @param {CommandSpec} spec - The command
 * @returns {string} The refusal
 */
export const refusalFor = (name, spec) =>
  spec.permission
    ? `\`/${name}\` needs the ${spec.permission} permission.`
    : `\`/${name}\` needs the ${(spec.roles ?? []).join(' or ')} role.`;
