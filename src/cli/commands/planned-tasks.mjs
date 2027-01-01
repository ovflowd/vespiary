import { invalid } from '#core/errors.mjs';
import { TASKS_SHOWN, TASK_SORTS } from '#services/constants.mjs';

import { choice, collect, enc, examples, intArg } from '../arguments.mjs';
import { bind, clientOptions } from '../context.mjs';
import { fetchProjectNames } from '../jobs.mjs';

/** @import { Command } from 'commander' */
/** @import { Column, CommandContext, Io } from '../types.d.ts' */

const MOVES = ['top', 'up', 'down'];
const PATH = '/tasks/planned';

/** @type {Column[]} */
const COLUMNS = [
  { key: 'id' },
  { key: 'project', from: 'projectName', max: 30 },
  {
    key: 'state',
    /**
     * @param {any} row - The task
     * @returns {string} The cell
     */
    get: row => row.state.replaceAll('-', ' '),
  },
  { key: 'title', max: 60 },
  {
    key: 'from',
    /**
     * @param {any} row - The task
     * @returns {string} The cell
     */
    get: row => (row.fromIssue ? `issue #${row.issue?.key}` : ''),
  },
  {
    key: 'why',
    /**
     * @param {any} row - The task
     * @returns {string} The cell
     */
    get: row => row.reason ?? '',
    max: 60,
  },
];

/**
 * Prints tasks as a table.
 *
 * @param {CommandContext} ctx - The command context
 * @param {any} body - What is printed as JSON
 * @param {any[]} tasks - The rows
 * @returns {Promise<void>}
 */
export const printTasks = async (ctx, body, tasks) => {
  const client = await ctx.client();
  const names = await fetchProjectNames(client);

  ctx.out.result(body, () =>
    ctx.out.table(
      tasks.map(task => ({
        ...task,
        projectName: names.get(task.projectId) ?? task.projectId,
      })),
      COLUMNS,
      { empty: 'nothing planned' }
    )
  );
};

/**
 * @param {CommandContext} ctx - The command context
 * @returns {Promise<void>}
 */
const listPlanned = async ctx => {
  const client = await ctx.client();
  const body = await client.get(PATH, {
    project: ctx.opts.project,
    goal: ctx.opts.goal,
    q: ctx.opts.search,
    state: ctx.opts.state,
    sort: ctx.opts.sort,
    job: ctx.opts.job,
    offset: ctx.opts.offset,
    limit: ctx.opts.limit,
  });

  await printTasks(ctx, body, body.tasks);
};

/**
 * @param {string[]} tasks - The values of --waits-for
 * @returns {string[]} The tasks, without the empty value that names none
 */
const needsOf = tasks => tasks.filter(Boolean);

/**
 * @param {CommandContext} ctx - The command context
 * @param {string} title - The new task
 * @returns {Promise<void>}
 */
const addTask = async (ctx, title) => {
  const { project, text, issue, person, goal, waitsFor: needs } = ctx.opts;
  const client = await ctx.client();
  const body = await client.post(PATH, {
    project,
    title,
    body: text,
    issue,
    person,
    goal,
    needs: needs && needsOf(needs),
  });

  await printTasks(ctx, body, [body.task]);
};

/**
 * @param {Record<string, any>} opts - The options of `tasks set`
 * @returns {Record<string, unknown>} What they change
 */
const changes = ({ goal, waitsFor: needs, ...opts }) => {
  const { title, text, issue, person, done, leaveOut, open } = opts;
  const stages = [done && 'done', leaveOut && 'dropped', open && 'open'];
  const [stage, extra] = stages.filter(Boolean);

  if (extra) {
    throw invalid('choose one of --done, --leave-out and --open');
  }

  const patch = Object.fromEntries(
    Object.entries({
      title,
      body: text,
      // An empty value takes it away.
      issue: issue === '' ? null : issue,
      person: person === '' ? null : person,
      goal: goal === '' ? null : goal,
      needs: needs && needsOf(needs),
      stage: stage || undefined,
    }).filter(([, value]) => value !== undefined)
  );

  if (Object.keys(patch).length === 0) {
    throw invalid('say what to change');
  }

  return patch;
};

/**
 * @param {CommandContext} ctx - The command context
 * @param {string} id - The task
 * @returns {Promise<void>}
 */
const setTask = async (ctx, id) => {
  const patch = changes(ctx.opts);
  const client = await ctx.client();
  const path = `${PATH}/${enc(id)}`;
  const { task } = await client.get(path);
  const body = await client.patch(path, { revision: task.revision, ...patch });

  await printTasks(ctx, body, [body.task]);
};

/**
 * @param {string | undefined} to - `top`, `up` or `down`
 * @param {{ before?: string, after?: string }} beside - The options of `move`
 * @returns {Record<string, string>} Where the task goes
 */
const moveOf = (to, { before, after }) => {
  if ([to, before, after].filter(Boolean).length !== 1) {
    throw invalid(`say one of ${MOVES.join(', ')}, --before or --after`);
  }

  if (to) {
    return { to: choice(MOVES, 'place')(to) };
  }

  return before ? { before } : { after: /** @type {string} */ (after) };
};

/**
 * @param {CommandContext} ctx - The command context
 * @param {string} id - The task
 * @param {string | undefined} to - `top`, `up` or `down`
 * @returns {Promise<void>}
 */
const moveTask = async (ctx, id, to) => {
  const where = moveOf(to, ctx.opts);
  const client = await ctx.client();
  const body = await client.post(`${PATH}/${enc(id)}/move`, where);

  await printTasks(ctx, body, [body.task]);
};

/**
 * Adds the commands for the tasks somebody writes down.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} tasks - The `tasks` command
 * @returns {void}
 */
export const registerPlannedTaskCommands = (io, tasks) => {
  const ls = tasks
    .command('planned')
    .option('--project <name>', 'only tasks of this project')
    .option('--goal <id>', "only tasks of this goal, or 'none'")
    .option('--search <text>', 'search titles and texts')
    .option(
      '--state <state>',
      TASKS_SHOWN.join(', '),
      choice(TASKS_SHOWN, 'state')
    )
    .option('--sort <by>', TASK_SORTS.join(', '), choice(TASK_SORTS, 'sort'))
    .option('--job <id>', 'the task of this job')
    .option(
      '--limit <n>',
      'how many (default 25)',
      intArg({ min: 1, max: 100 })
    )
    .option('--offset <n>', 'skip matching tasks', intArg({ min: 0 }))
    .description('list the tasks written down, the open ones in order');
  bind(io, clientOptions(ls), listPlanned);

  const add = tasks
    .command('add')
    .argument('<title>', 'what should happen, in one line')
    .requiredOption('--project <name>', 'where it belongs')
    .option('--text <text>', 'more about it')
    .option('--issue <reference>', 'its issue, such as #12 or an address')
    .option('--person <name>', 'who does it, so Vespiary never starts it')
    .option('--goal <id>', 'the goal it is part of')
    .option('--waits-for <task>', 'a task of the goal done first', collect)
    .description('write a task down');
  examples(add, ["vespiary tasks add 'Add a sitemap' --project web"]);
  bind(io, clientOptions(add), addTask);

  const set = tasks
    .command('set')
    .argument('<id>', 'the task, from tasks planned')
    .option('--title <title>', 'a new title')
    .option('--text <text>', 'a new text')
    .option('--issue <reference>', "its issue, or '' for none")
    .option('--person <name>', "who does it, or '' for Vespiary")
    .option('--goal <id>', "its goal, or '' for none")
    .option('--waits-for <task>', "a task done first, or '' for none", collect)
    .option('--done', 'mark it done')
    .option('--leave-out', 'leave it out')
    .option('--open', 'open it again')
    .description('change a task, or close or reopen it');
  bind(io, clientOptions(set), setTask);

  const move = tasks
    .command('move')
    .argument('<id>', 'the task')
    .argument('[place]', MOVES.join(', '))
    .option('--before <task>', 'put it before this task of the project')
    .option('--after <task>', 'put it after this task of the project')
    .description("move a task in its project's list");
  bind(io, clientOptions(move), moveTask);
};
