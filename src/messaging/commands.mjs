import { isVespiaryError } from '#core/errors.mjs';
import { truncate } from '#core/text.mjs';
import { ACTIVE_STATES, PERSON_ROLES } from '#services/constants.mjs';

import { statusLines } from './brief.mjs';
import {
  CommandError,
  jobLine,
  mayRun,
  refusalFor,
  resolveJob,
} from './command-utils.mjs';
import { CHAT_LIST_LIMIT, RECENTLY_FINISHED } from './constants.mjs';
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
    roles: PERSON_ROLES,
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
    roles: PERSON_ROLES,
    /**
     * Lists the next queued jobs.
     *
     * @param {CommandContext} ctx - Services
     * @returns {Promise<string>} The queue
     */
    async run({ services }) {
      const queued = await services.queue.list({ state: 'queued' });

      if (queued.length === 0) {
        return 'The queue is empty.';
      }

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
    roles: PERSON_ROLES,
    /**
     * Lists running and recently finished jobs.
     *
     * @param {CommandContext} ctx - Services
     * @returns {Promise<string>} Both lists
     */
    async run({ services }) {
      const running = await services.jobs.list({
        state: [...ACTIVE_STATES],
        limit: CHAT_LIST_LIMIT,
      });
      const finished = await services.jobs.list({
        state: ['succeeded', 'failed', 'parked', 'cancelled'],
        limit: RECENTLY_FINISHED,
      });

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
    roles: PERSON_ROLES,
    /**
     * Describes one job for chat: state, branch, error and result summary.
     *
     * @param {CommandContext} ctx - Services
     * @param {string[]} args - The job id
     * @returns {Promise<string>} Its details
     */
    async run({ services }, [id]) {
      const job = await resolveJob(services, id);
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
 * @param {CommandContext} ctx - Who runs it, where
 * @param {Command} command - The parsed command
 * @returns {Promise<string | null>} The answer, or null when `name` is not a
 * chat command
 */
export const dispatchChatCommand = async (ctx, command) => {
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
    return await spec.run(ctx, command.args, command.rest);
  } catch (error) {
    return answerFor(error);
  }
};
