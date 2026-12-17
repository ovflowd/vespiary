import { hasErrorCode } from '#core/errors.mjs';
import { truncate } from '#core/text.mjs';
import { effectivePermissions, may } from '#services/permissions.mjs';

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
 * @returns {Promise<Job[]>} The matching jobs
 */
const jobsMatching = async (services, wanted) => {
  const recent = await services.jobs.list({ limit: RECENT_JOBS_SCANNED });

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
 * @returns {Promise<Job>} The one job it names
 * @throws {CommandError} When it names no job or several
 */
export const resolveJob = async (services, arg) => {
  if (!arg) {
    throw new CommandError('Which job? Give its id.');
  }

  const wanted = arg.replaceAll(/^`|`$/g, '').toLowerCase();

  try {
    return await services.jobs.get(wanted);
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

  const matches = await jobsMatching(services, wanted);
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
  const job = await resolveJob(ctx.services, arg);
  const project = await ctx.services.projects.get(job.projectId);

  if (!may(ctx.person, 'queue', { project })) {
    throw new CommandError(`You may not change jobs of ${project.name}.`);
  }

  return job;
};

/**
 * Tells which jobs a person may read about in chat: all of them unless their
 * permissions name projects, so read commands never leak job titles from
 * projects out of their scope.
 *
 * @param {CommandContext} ctx - Who asks
 * @returns {Promise<(job: Job) => boolean>} True for a job they may see
 */
export const jobVisibility = async ctx => {
  const { projects } = effectivePermissions(ctx.person);

  if (projects === null) {
    return () => true;
  }

  const known = await ctx.services.projects.list();
  const visible = new Set(
    known
      .filter(
        project =>
          projects.includes(project.id) || projects.includes(project.name)
      )
      .map(project => project.id)
  );

  return job => visible.has(job.projectId);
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
 * @returns {{ by: string }} The actor field
 */
export const actorOf = ctx => ({ by: `chat:${ctx.person.name}` });

/**
 * Tells whether a person may run a command: by its permission when it names
 * one, else by its roles.
 *
 * @param {CommandContext['person']} person - The person
 * @param {CommandSpec} spec - The command
 * @returns {boolean} True when they may
 */
export const mayRun = (person, spec) =>
  spec.permission
    ? may(person, spec.permission)
    : (spec.roles ?? []).some(role =>
        person.roles.includes(/** @type {any} */ (role))
      );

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
