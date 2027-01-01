import { can } from '#access/index.mjs';
import { isVespiaryError } from '#core/errors.mjs';
import { ACTIVE_STATES, PERSON_ROLES } from '#services/constants.mjs';

import { lineExcerpt } from './approval-text.mjs';
import { statusLines } from './brief.mjs';
import { jobProjectScope, mayRun, queueReplyNeeds } from './command-access.mjs';
import { CommandError, refusalFor } from './command-errors.mjs';
import { CHAT_LIST_LIMIT, RECENTLY_FINISHED } from './constants.mjs';
import { gateFailureInChat } from './gate-failure.mjs';
import { jobLine, resolveJob } from './job-resolution.mjs';
import { PEOPLE_COMMANDS } from './people-commands.mjs';
import { QUEUE_COMMANDS } from './queue-commands.mjs';

/** @import { Command, CommandContext, CommandSpec } from './types.d.ts' */

/**
 * Errors that are Vespiary's fault, not the person's: they propagate instead of
 * being explained.
 */
const UNEXPECTED_CODES = new Set(['E_INTERNAL', 'E_UNAVAILABLE']);

/**
 * Lists rows, or `_none_` when there are none.
 *
 * @param {string[]} rows - List lines
 * @returns {string[]} The rows, or one placeholder
 */
const orNone = rows => (rows.length ? rows : ['_none_']);

/**
 * A part of a job that somebody else wrote, as `/job` quotes it.
 *
 * @param {string} text - The text
 * @param {number} limit - The most characters of it
 * @returns {string} The code span
 */
const jobText = (text, limit) =>
  lineExcerpt(text, limit, 'the dashboard has the whole text');

/**
 * The projects a reader may see in chat job listings.
 * @param {CommandContext} ctx - Services and the reader
 * @param {boolean} captureAll - Resolve an unrestricted scope to ids
 * @returns {Promise<string[] | null>} The projects to query
 */
const chatJobProjects = (ctx, captureAll = false) =>
  can(ctx.person, 'job.view')
    ? jobProjectScope(ctx, captureAll)
    : Promise.resolve([]);

/** @type {Record<string, CommandSpec>} */
const COMMANDS = {
  help: {
    usage: '/help',
    help: 'this list',
    roles: PERSON_ROLES,
    /**
     * Lists the commands the person may run.
     *
     * @param {CommandContext} ctx - Who asks
     * @returns {Promise<string>} The command list
     */
    async run(ctx) {
      const lines = Object.values(COMMANDS)
        .filter(spec => mayRun(ctx.person, spec))
        .map(spec => `- \`${spec.usage}\` ${spec.help}`);

      return [
        '**Commands**',
        ...lines,
        '',
        'Anything else you write to me (mention me in the group) goes to the orchestrator.',
      ].join('\n');
    },
  },

  status: {
    usage: '/status',
    help: 'orchestrator, queue and usage at a glance',
    permission: 'ask',
    replyPermission: 'job.view',
    /**
     * Answers with the brief's status lines.
     *
     * @param {CommandContext} ctx - Services and the current time
     * @returns {Promise<string>} The status
     */
    async run(ctx) {
      const { services, now, person, visibility } = ctx;
      if (!can(person, 'instance.owner')) {
        const projectIds = await chatJobProjects(ctx, true);
        const counts = await services.jobs.counts({ projectIds });
        visibility.requiredProjects = projectIds ?? [];
        return `⚙️ **Jobs** ${counts.running + counts.leased} running, ${counts.queued} queued, ${counts.parked} parked`;
      }
      visibility.ownerOnly = true;
      const status = await statusLines(services, now);

      return status.lines.join('\n');
    },
  },

  queue: {
    usage: '/queue',
    help: 'the next queued jobs',
    permission: 'ask',
    replyPermission: 'job.view',
    /**
     * Lists the next queued jobs in the person's projects.
     *
     * @param {CommandContext} ctx - Services and who asks
     * @returns {Promise<string>} The queue
     */
    async run(ctx) {
      const projectIds = await chatJobProjects(ctx, true);
      const { jobs, total } = await ctx.services.queue.page({
        state: 'queued',
        projectIds,
        limit: CHAT_LIST_LIMIT,
      });
      ctx.visibility.requiredProjects = projectIds ?? [];

      if (total === 0) {
        return 'The queue is empty.';
      }

      const more =
        total > jobs.length ? [`_... and ${total - jobs.length} more_`] : [];
      const shown = jobs.map(
        (job, index) => `${index + 1}. ${jobLine(job).slice(2)}`
      );

      return [`**Queue** (${total})`, ...shown, ...more].join('\n');
    },
  },

  jobs: {
    usage: '/jobs',
    help: 'running and recently finished jobs',
    permission: 'ask',
    replyPermission: 'job.view',
    /**
     * Lists running and recently finished jobs in the person's projects.
     *
     * @param {CommandContext} ctx - Services and who asks
     * @returns {Promise<string>} Both lists
     */
    async run(ctx) {
      const projectIds = await chatJobProjects(ctx);
      const running = await ctx.services.jobs.list({
        state: [...ACTIVE_STATES],
        projectIds,
        limit: CHAT_LIST_LIMIT,
      });
      const finished = await ctx.services.jobs.list({
        state: ['succeeded', 'failed', 'parked', 'cancelled'],
        projectIds,
        limit: RECENTLY_FINISHED,
      });
      ctx.visibility.requiredProjects = [
        ...new Set([...running, ...finished].map(job => job.projectId)),
      ];

      return [
        `**Running** (${running.length})`,
        ...orNone(running.map(jobLine)),
        '**Recently finished**',
        ...orNone(finished.map(jobLine)),
      ].join('\n');
    },
  },

  job: {
    usage: '/job <id>',
    help: "one job's details",
    permission: 'ask',
    replyPermission: 'job.view',
    /**
     * Describes one job for chat: state, branch, error and result summary.
     *
     * @param {CommandContext} ctx - Services and who asks
     * @param {string[]} args - The job id
     * @returns {Promise<string>} Its details
     */
    async run(ctx, [id]) {
      const projectIds = await chatJobProjects(ctx, true);
      ctx.visibility.requiredProjects = projectIds ?? [];
      const job = await resolveJob(ctx.services, id, projectIds);

      ctx.visibility.projectId = job.projectId;
      delete ctx.visibility.requiredProjects;
      let error = job.error ? `Error: ${jobText(job.error, 300)}` : null;
      const gate = await gateFailureInChat(ctx.services, job, job.id);
      if (gate) {
        error = `Error: ${gate}`;
      }
      const optional = [
        job.branch ? `Branch ${lineExcerpt(job.branch, Infinity)}` : null,
        error,
        job.metadata.cancelled
          ? `Cancelled: ${jobText(job.metadata.cancelled.reason, 300)}`
          : null,
        job.resultSummary ? `Result: ${jobText(job.resultSummary, 500)}` : null,
      ];

      return [
        `**Job** \`${job.id}\` ${lineExcerpt(job.title, 120)}`,
        `State ${job.state}, priority ${job.priority}, attempt ${job.attempts}/${job.maxAttempts}, ${job.provider}`,
        ...optional.filter(line => line !== null),
      ].join('\n');
    },
  },

  ...QUEUE_COMMANDS,
  ...PEOPLE_COMMANDS,
};

/**
 * Turns a refusal into the answer shown to the person; anything unexpected is
 * thrown on.
 *
 * @param {unknown} error - What the command threw
 * @returns {string} The answer
 */
const answerFor = error => {
  if (error instanceof CommandError) {
    return error.message;
  }

  if (isVespiaryError(error) && !UNEXPECTED_CODES.has(error.code)) {
    return `Could not do that: ${error.message}`;
  }

  throw error;
};

/**
 * Runs a chat command for a known person. Refusals and usage errors come back
 * as text; anything unexpected throws.
 *
 * @param {Omit<CommandContext, 'visibility'>} ctx - Who runs it, where
 * @param {Command} command - The parsed command
 * @param {CommandContext['visibility']} [visibility] - Filled with the access
 * needed to read the answer later
 * @returns {Promise<string | null>} The answer, or null when `name` is not a
 * chat command
 */
export const dispatchChatCommand = async (ctx, command, visibility = {}) => {
  const spec = Object.hasOwn(COMMANDS, command.name)
    ? COMMANDS[command.name]
    : undefined;

  if (!spec) {
    return null;
  }

  if (!mayRun(ctx.person, spec)) {
    return refusalFor(command.name, spec);
  }

  try {
    visibility.requiredPermission =
      spec.replyPermission ??
      (spec.permission === 'queue' ? queueReplyNeeds(ctx.person) : undefined);
    if (
      spec.roles &&
      spec.roles.length < PERSON_ROLES.length &&
      !spec.permission
    ) {
      visibility.requiredRoles = [...spec.roles];
    }
    return await spec.run({ ...ctx, visibility }, command.args, command.rest);
  } catch (error) {
    return answerFor(error);
  }
};

/**
 * The commands a person may run, as `/help` lists them.
 *
 * @param {CommandContext['person']} person - Who asks
 * @returns {{ name: string, usage: string, help: string }[]} Each command's
 * name, usage and one-line help
 */
export const commandsFor = person =>
  Object.entries(COMMANDS)
    .filter(([, spec]) => mayRun(person, spec))
    .map(([name, spec]) => ({ name, usage: spec.usage, help: spec.help }));
