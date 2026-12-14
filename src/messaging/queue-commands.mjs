import { truncate } from '#core/text.mjs';
import { TRUSTED_ROLES } from '#services/constants.mjs';

import {
  actorOf,
  auditCommand,
  CommandError,
  resolveJob,
} from './command-utils.mjs';
import { shortId } from './format.mjs';

/** @import { CommandContext, CommandSpec } from './types.d.ts' */

const OWNER_ONLY = /** @type {const} */ (['owner']);
const MOVES = /** @type {const} */ (['up', 'down', 'top', 'bottom']);
const PRIORITY = /^-?\d{1,4}$/;

/**
 * Sets a job's priority to a number.
 *
 * @param {CommandContext} ctx - Who runs it
 * @param {string} jobId - The job
 * @param {number} priority - New priority
 * @returns {Promise<string>} The answer
 */
const setPriority = async (ctx, jobId, priority) => {
  const updated = await ctx.services.queue.setPriority(
    jobId,
    priority,
    actorOf(ctx)
  );

  await auditCommand(ctx, 'queue.priority', jobId, {
    priority: updated.priority,
  });

  return `\`${shortId(jobId)}\` now has priority ${updated.priority}.`;
};

/**
 * Moves a queued job up, down, to the top or the bottom.
 *
 * @param {CommandContext} ctx - Who runs it
 * @param {string} jobId - The job
 * @param {string | undefined} to - Where to, as typed
 * @returns {Promise<string>} The answer, with the job's new position
 */
const moveJob = async (ctx, jobId, to) => {
  const move = MOVES.find(candidate => candidate === to?.toLowerCase());

  if (!move) {
    throw new CommandError('Usage: `/prio <id> up|down|top|bottom|<n>`');
  }

  await ctx.services.queue.move(jobId, move, actorOf(ctx));
  await auditCommand(ctx, 'queue.move', jobId, { to: move });

  const queued = await ctx.services.queue.list({ state: 'queued' });
  const position = queued.find(item => item.id === jobId)?.position;

  return `Moved \`${shortId(jobId)}\` ${move}${position ? `, now #${position}` : ''}.`;
};

/** @type {Record<string, CommandSpec>} */
export const QUEUE_COMMANDS = {
  cancel: {
    usage: '/cancel <id>',
    help: 'cancel a job',
    roles: TRUSTED_ROLES,
    /**
     * Cancels a job from chat and audits it.
     *
     * @param {CommandContext} ctx - Who runs it
     * @param {string[]} args - The job id
     * @returns {Promise<string>} The answer
     */
    async run(ctx, [id]) {
      const job = await resolveJob(ctx.services, id);

      await ctx.services.queue.cancel(job.id, {
        ...actorOf(ctx),
        reason: 'cancelled from chat',
      });
      await auditCommand(ctx, 'queue.cancel', job.id);

      return `Cancelled \`${shortId(job.id)}\` ${truncate(job.title, 80)}.`;
    },
  },

  prio: {
    usage: '/prio <id> up|down|top|bottom|<n>',
    help: 'move a queued job or set its priority',
    roles: TRUSTED_ROLES,
    /**
     * Moves a job in the queue, or sets its priority.
     *
     * @param {CommandContext} ctx - Who runs it
     * @param {string[]} args - The job id and where to
     * @returns {Promise<string>} The answer
     */
    async run(ctx, [id, to]) {
      const job = await resolveJob(ctx.services, id);

      if (to && PRIORITY.test(to)) {
        return setPriority(ctx, job.id, Number(to));
      }

      return moveJob(ctx, job.id, to);
    },
  },

  park: {
    usage: '/park <id>',
    help: 'hold a job until resumed',
    roles: TRUSTED_ROLES,
    /**
     * Parks a job from chat, keeping it out of the queue until resumed.
     *
     * @param {CommandContext} ctx - Who runs it
     * @param {string[]} args - The job id
     * @returns {Promise<string>} The answer
     */
    async run(ctx, [id]) {
      const job = await resolveJob(ctx.services, id);

      await ctx.services.queue.park(job.id, actorOf(ctx));
      await auditCommand(ctx, 'queue.park', job.id);

      return `Parked \`${shortId(job.id)}\`.`;
    },
  },

  resume: {
    usage: '/resume <id>',
    help: 'put a parked or cancelled job back in the queue',
    roles: TRUSTED_ROLES,
    /**
     * Puts a parked or cancelled job back in the queue.
     *
     * @param {CommandContext} ctx - Who runs it
     * @param {string[]} args - The job id
     * @returns {Promise<string>} The answer
     */
    async run(ctx, [id]) {
      const job = await resolveJob(ctx.services, id);

      await ctx.services.queue.resume(job.id, actorOf(ctx));
      await auditCommand(ctx, 'queue.resume', job.id);

      return `Resumed \`${shortId(job.id)}\`.`;
    },
  },

  clear: {
    usage: '/clear [project] confirm',
    help: 'cancel every queued job (asks for confirmation)',
    roles: OWNER_ONLY,
    /**
     * Cancels every queued job, after a confirmation.
     *
     * @param {CommandContext} ctx - Who runs it
     * @param {string[]} args - An optional project, then `confirm`
     * @returns {Promise<string>} The answer, or the confirmation question
     */
    async run(ctx, args) {
      const confirmed = args.at(-1)?.toLowerCase() === 'confirm';
      const project = (confirmed ? args.slice(0, -1) : args)[0];
      const queued = await ctx.services.queue.list({
        state: 'queued',
        project,
      });

      if (queued.length === 0) {
        return 'Nothing queued to clear.';
      }

      if (!confirmed) {
        const scope = project ? ` of ${project}` : '';
        const again = project ? `${project} ` : '';

        return `This cancels ${queued.length} queued job(s)${scope}. Send \`/clear ${again}confirm\` to go ahead.`;
      }

      const result = await ctx.services.queue.clear({ project }, actorOf(ctx));

      await auditCommand(ctx, 'queue.clear', project ?? null, {
        cancelled: result.cancelled,
      });

      return `Cleared ${result.cancelled} queued job(s).`;
    },
  },
};
