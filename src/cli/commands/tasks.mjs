import { TASK_STATES } from '#services/constants.mjs';

import { choice, examples, intArg } from '../arguments.mjs';
import { bind, clientOptions } from '../context.mjs';
import { fetchProjectNames } from '../jobs.mjs';
import { registerPlannedTaskCommands } from './planned-tasks.mjs';
import { registerTaskBoardCommands } from './task-boards.mjs';
import { registerTaskGoalCommands } from './task-goals.mjs';
import { registerTaskLinkCommands } from './task-links.mjs';
import { registerTaskStartCommand } from './task-start.mjs';

/** @import { Command } from 'commander' */
/** @import { Column, CommandContext, Io } from '../types.d.ts' */

const DEFAULT_TASK_LIMIT = 25;

/**
 * The issue's number.
 *
 * @param {any} row - The task
 * @returns {string} The cell
 */
const issueCell = ({ key }) => `#${key}`;

/**
 * How far the work got, with whether the merge queue landed it.
 *
 * @param {any} row - The task
 * @returns {string} The cell
 */
const stateCell = ({ state, landed }) => {
  const text = state.replaceAll('-', ' ');

  if (landed === null) {
    return text;
  }

  return landed ? `${text}, landed` : `${text}, not landed`;
};

/**
 * The newest job, and how many more there are.
 *
 * @param {any} row - The task
 * @returns {string} The cell
 */
const jobsCell = ({ jobs, jobCount }) =>
  jobCount > 1 ? `${jobs[0].id} +${jobCount - 1}` : jobs[0].id;

/**
 * The issue's title, which its Git host may not have given.
 *
 * @param {any} row - The task
 * @returns {string} The cell
 */
const titleCell = ({ title, issueState }) =>
  `${title ?? 'Details unavailable'}${issueState === 'closed' ? ' (closed)' : ''}`;

/** @type {Column[]} */
const TASK_COLUMNS = [
  { key: 'issue', get: issueCell },
  { key: 'project', from: 'projectName', max: 30 },
  { key: 'state', get: stateCell },
  { key: 'jobs', get: jobsCell },
  { key: 'updated', from: 'lastActivityAt', format: 'time' },
  { key: 'title', get: titleCell, max: 80 },
];

/**
 * Lists the issues that jobs were given.
 *
 * @param {CommandContext} ctx - The command context
 * @returns {Promise<void>}
 */
const listTasks = async ctx => {
  const limit = ctx.opts.limit ?? DEFAULT_TASK_LIMIT;
  const client = await ctx.client();
  const body = await client.get('/tasks', {
    state: ctx.opts.state,
    project: ctx.opts.project,
    q: ctx.opts.search,
    offset: ctx.opts.offset,
    limit,
  });
  const names = await fetchProjectNames(client);

  ctx.out.result(body, ({ tasks, total, offset, truncated }) => {
    ctx.out.table(
      tasks.map((/** @type {any} */ task) => ({
        ...task,
        projectName: names.get(task.projectId) ?? task.projectId,
      })),
      TASK_COLUMNS,
      {
        empty:
          total > offset
            ? 'the Git host shows none of these issues'
            : 'no linked issues',
      }
    );

    if (offset < total) {
      const last = Math.min(offset + limit, total);
      const more = last < total ? ` (more: --offset ${last})` : '';

      ctx.out.line(
        ctx.out.style('dim', `${offset + 1}-${last} of ${total}${more}`)
      );
    }

    if (truncated) {
      ctx.out.warn('older jobs are not included');
    }
  });
};

/**
 * Registers the `tasks` command group.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} program - The root command
 * @returns {void}
 */
export const registerTaskCommands = (io, program) => {
  const tasks = program
    .command('tasks')
    .description('tasks you wrote down, and the issues that jobs work on');
  const ls = tasks
    .command('ls')
    .alias('list')
    .option(
      '--state <state>',
      TASK_STATES.join(', '),
      choice(TASK_STATES, 'state')
    )
    .option('--project <name>', 'only issues of this project')
    .option('--search <text>', "search issue number, address or jobs' titles")
    .option(
      '--limit <n>',
      'how many (default 25)',
      intArg({ min: 1, max: 100 })
    )
    .option('--offset <n>', 'skip matching tasks', intArg({ min: 0 }))
    .description('list linked issues, latest activity first');

  examples(ls, ['vespiary tasks ls --state needs-attention --project web']);
  bind(io, clientOptions(ls), listTasks);
  registerPlannedTaskCommands(io, tasks);
  registerTaskStartCommand(io, tasks);
  registerTaskLinkCommands(io, tasks);
  registerTaskBoardCommands(io, tasks);
  registerTaskGoalCommands(io, tasks);
};
