import { isVespiaryError } from '#core/errors.mjs';
import { truncate } from '#core/text.mjs';
import { ACTIVE_STATES, PERSON_ROLES } from '#services/constants.mjs';

import { statusLines } from './brief.mjs';
import {
  CommandError,
  jobLine,
  jobVisibility,
  mayRun,
  refusalFor,
  resolveJob,
} from './command-utils.mjs';
import {
  CHAT_LIST_LIMIT,
  RECENT_JOBS_SCANNED,
  RECENTLY_FINISHED,
} from './constants.mjs';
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
    /**
     * Answers with the brief's status lines.
     *
     * @param {CommandContext} ctx - Services and the current time
     * @returns {Promise<string>} The status
     */
    async run({ services, now }) {
      const status = await statusLines(services, now);

      return status.lines.join('\n');
    },
  },

  queue: {
    usage: '/queue',
    help: 'the next queued jobs',
    permission: 'ask',
    /**
     * Lists the next queued jobs in the person's projects.
     *
     * @param {CommandContext} ctx - Services and who asks
     * @returns {Promise<string>} The queue
     */
    async run(ctx) {
      const visible = await jobVisibility(ctx);
      const all = await ctx.services.queue.list({ state: 'queued' });
      const queued = all.filter(visible);

      if (queued.length === 0) {
        return 'The queue is empty.';
      }

      // Even jobs beyond the displayed page contribute to the total.
      ctx.visibility.requiredProjects = [
        ...new Set(queued.map(job => job.projectId)),
      ];
      const more =
        queued.length > CHAT_LIST_LIMIT
          ? [`_... and ${queued.length - CHAT_LIST_LIMIT} more_`]
          : [];
      const shown = queued
        .slice(0, CHAT_LIST_LIMIT)
        .map(job => `${job.position ?? '-'}. ${jobLine(job).slice(2)}`);

      return [`**Queue** (${queued.length})`, ...shown, ...more].join('\n');
    },
  },

  jobs: {
    usage: '/jobs',
    help: 'running and recently finished jobs',
    permission: 'ask',
    /**
     * Lists running and recently finished jobs in the person's projects.
     *
     * @param {CommandContext} ctx - Services and who asks
     * @returns {Promise<string>} Both lists
     */
    async run(ctx) {
      const visible = await jobVisibility(ctx);
      const active = await ctx.services.jobs.list({
        state: [...ACTIVE_STATES],
        limit: RECENT_JOBS_SCANNED,
      });
      const done = await ctx.services.jobs.list({
        state: ['succeeded', 'failed', 'parked', 'cancelled'],
        limit: RECENT_JOBS_SCANNED,
      });
      const running = active.filter(visible).slice(0, CHAT_LIST_LIMIT);
      const finished = done.filter(visible).slice(0, RECENTLY_FINISHED);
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
    /**
     * Describes one job for chat: state, branch, error and result summary.
     *
     * @param {CommandContext} ctx - Services and who asks
     * @param {string[]} args - The job id
     * @returns {Promise<string>} Its details
     */
    async run(ctx, [id]) {
      const job = await resolveJob(ctx.services, id);
      const visible = await jobVisibility(ctx);

      // The same answer as for a missing job, so ids out of scope are not
      // confirmed either.
      if (!visible(job)) {
        throw new CommandError(`No job \`${id}\`.`);
      }
      ctx.visibility.projectId = job.projectId;
      const optional = [
        job.branch ? `Branch \`${job.branch}\`` : null,
        job.error ? `Error: ${truncate(job.error, 300)}` : null,
        job.resultSummary
          ? `Result: ${truncate(job.resultSummary, 500)}`
          : null,
      ];

      return [
        `**${truncate(job.title, 120)}** \`${job.id}\``,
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
    if (spec.roles && !spec.permission) {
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
