/**
 * Goals of tasks, from the command line. Starting one shows all it would run
 * first, or a script names the plan it read.
 */

import { conflict, invalid } from '#core/errors.mjs';

import { enc } from '../arguments.mjs';
import { bind, clientOptions } from '../context.mjs';
import { fetchProjectNames } from '../jobs.mjs';
import { tell } from '../output.mjs';
import { printTasks } from './planned-tasks.mjs';
import { quote } from './task-start.mjs';

/** @import { Command } from 'commander' */
/** @import { Column, CommandContext, Io } from '../types.d.ts' */

const PATH = '/tasks/goals';

/** @type {Column[]} */
const COLUMNS = [
  { key: 'id' },
  { key: 'project', from: 'projectName', max: 30 },
  { key: 'stage' },
  {
    key: 'done',
    /**
     * @param {any} row - A goal
     * @returns {string} The cell
     */
    get: row => `${row.done} of ${row.total}`,
  },
  { key: 'title', max: 50 },
  {
    key: 'why',
    /**
     * @param {any} row - A goal
     * @returns {string} The cell
     */
    get: row => row.reason ?? '',
    max: 80,
  },
];

/**
 * @param {CommandContext} ctx - The command context
 * @param {any} body - What is printed as JSON
 * @param {any[]} goals - The rows
 * @returns {Promise<void>}
 */
const printGoals = async (ctx, body, goals) => {
  const client = await ctx.client();
  const names = await fetchProjectNames(client);

  ctx.out.result(body, () =>
    ctx.out.table(
      goals.map(goal => ({
        ...goal,
        projectName: names.get(goal.projectId) ?? goal.projectId,
      })),
      COLUMNS,
      { empty: 'no goals' }
    )
  );
};

/**
 * @param {CommandContext} ctx - The command context
 * @returns {Promise<void>}
 */
const listGoals = async ctx => {
  const client = await ctx.client();
  const body = await client.get(PATH, {
    project: ctx.opts.project,
    state: ctx.opts.done ? 'done' : undefined,
  });

  await printGoals(ctx, body, body.goals);
};

/**
 * @param {CommandContext} ctx - The command context
 * @param {string} title - The new goal
 * @returns {Promise<void>}
 */
const addGoal = async (ctx, title) => {
  const { project, text } = ctx.opts;
  const client = await ctx.client();
  const body = await client.post(PATH, { project, title, body: text });

  await printGoals(ctx, body, [body.goal]);
};

/**
 * @param {CommandContext} ctx - The command context
 * @param {string} id - The goal
 * @returns {Promise<void>}
 */
const showGoal = async (ctx, id) => {
  const client = await ctx.client();
  const body = await client.get(`${PATH}/${enc(id)}`);
  const tasks = body.goal.tasks.map((/** @type {any} */ task) => ({
    ...task,
    reason: task.waits ?? task.reason,
  }));

  await printGoals(ctx, body, [body.goal]);

  if (!ctx.opts.json) {
    await printTasks(ctx, body, tasks);
  }
};

/**
 * @param {CommandContext} ctx - The command context
 * @param {string} id - The goal
 * @returns {Promise<void>}
 */
const setGoal = async (ctx, id) => {
  const { title, text } = ctx.opts;

  if (title === undefined && text === undefined) {
    throw invalid('say what to change');
  }

  const client = await ctx.client();
  const path = `${PATH}/${enc(id)}`;
  const { goal } = await client.get(path);
  const body = await client.patch(path, {
    revision: goal.revision,
    title,
    body: text,
  });

  await printGoals(ctx, body, [body.goal]);
};

/**
 * @param {CommandContext} ctx - The command context
 * @param {any} preview - What Start agrees to
 * @returns {void}
 */
const showPlan = (ctx, { title, body, tasks }) => {
  tell(ctx, `Goal: ${title}`);

  if (body) {
    quote(ctx, body);
  }

  for (const [index, task] of tasks.entries()) {
    const after = task.after.length ? ` (after ${task.after.join(', ')})` : '';
    tell(ctx, `Task ${index + 1}: ${task.title}${after}`);

    if (task.note) {
      tell(ctx, task.note);
    }

    if (task.issue) {
      tell(ctx, `Linked issue #${task.issue.key} (${task.issue.url})`);
    }

    quote(ctx, task.body || 'This task has no text.');
  }

  if (tasks.some((/** @type {any} */ task) => task.issue)) {
    tell(
      ctx,
      'Where you are an owner, the job of a task may comment on its linked issue and close it, as the project is set up.'
    );
  }
};

/**
 * @param {CommandContext} ctx - The command context
 * @param {string} id - The goal
 * @returns {Promise<any>} What its Start would agree to
 */
const read = async (ctx, id) => {
  const client = await ctx.client();
  const { preview } = await client.get(`${PATH}/${enc(id)}/start`);

  return preview;
};

/**
 * @param {CommandContext} ctx - The command context
 * @param {string} id - The goal
 * @returns {Promise<void>}
 */
const showStart = async (ctx, id) => {
  const preview = await read(ctx, id);

  ctx.out.result({ preview }, () => {
    showPlan(ctx, preview);
    ctx.out.line(preview.refusal ?? `Plan: ${preview.plan}`);
  });
};

/**
 * @param {CommandContext} ctx - The command context
 * @param {string} id - The goal
 * @returns {Promise<string>} The plan the person agreed to, or the one a script
 * names
 */
const agreed = async (ctx, id) => {
  if (ctx.opts.plan !== undefined) {
    return ctx.opts.plan;
  }

  const preview = await read(ctx, id);

  if (preview.refusal) {
    throw conflict(preview.refusal);
  }

  showPlan(ctx, preview);
  await ctx.confirm(
    'Start this goal? Vespiary starts these tasks, and you vouch for their text.'
  );

  return preview.plan;
};

/**
 * @param {CommandContext} ctx - The command context
 * @param {string} id - The goal
 * @returns {Promise<void>}
 */
const startGoal = async (ctx, id) => {
  const { plan: named, json } = ctx.opts;

  if (named === undefined && (!ctx.interactive || json)) {
    throw invalid(
      `Starting shows what the goal runs and asks you, which takes a terminal and no --json. Read it with \`vespiary tasks goals plan ${id}\`, then run \`vespiary tasks goals start ${id} --plan <plan>\``
    );
  }

  const plan = await agreed(ctx, id);
  const client = await ctx.client();
  const body = await client.post(`${PATH}/${enc(id)}/start`, { plan });

  await printGoals(ctx, body, [body.goal]);
};

/**
 * @param {CommandContext} ctx - The command context
 * @param {string} id - The goal
 * @returns {Promise<void>}
 */
const pauseGoal = async (ctx, id) => {
  const client = await ctx.client();
  const body = await client.post(`${PATH}/${enc(id)}/pause`);

  await printGoals(ctx, body, [body.goal]);
};

/**
 * @param {CommandContext} ctx - The command context
 * @param {string} id - The goal
 * @returns {Promise<void>}
 */
const removeGoal = async (ctx, id) => {
  await ctx.confirm('Delete this goal? Its tasks stay.');
  const client = await ctx.client();
  const body = await client.delete(`${PATH}/${enc(id)}`);

  ctx.out.result(body, () => ctx.out.line(`deleted ${body.removed}`));
};

/**
 * Adds the `tasks goals` commands.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} tasks - The `tasks` command
 * @returns {void}
 */
export const registerTaskGoalCommands = (io, tasks) => {
  const goals = tasks
    .command('goals')
    .description('goals: tasks grouped and worked through in order');

  const ls = goals
    .command('ls')
    .alias('list')
    .option('--project <name>', 'only goals of this project')
    .option('--done', 'the goals that are done')
    .description('list the goals and how far they are');
  bind(io, clientOptions(ls), listGoals);

  const add = goals
    .command('add')
    .argument('<title>', 'what should be there at the end, in one line')
    .requiredOption('--project <name>', 'where it belongs')
    .option('--text <text>', 'more about it, which each job of it is told')
    .description('write a goal down');
  bind(io, clientOptions(add), addGoal);

  const show = goals
    .command('show')
    .argument('<id>', 'the goal, from tasks goals ls')
    .description('a goal with its tasks in order');
  bind(io, clientOptions(show), showGoal);

  const set = goals
    .command('set')
    .argument('<id>', 'the goal')
    .option('--title <title>', 'a new title')
    .option('--text <text>', 'a new text')
    .description('change what a goal says');
  bind(io, clientOptions(set), setGoal);

  const plan = goals
    .command('plan')
    .argument('<id>', 'the goal')
    .description('show what Start would run, and the plan it goes under');
  bind(io, clientOptions(plan), showStart);

  const start = goals
    .command('start')
    .argument('<id>', 'the goal')
    .option('--plan <plan>', 'start what you read under this plan')
    .description('start or resume a goal, which works through its tasks');
  bind(io, clientOptions(start), startGoal);

  const pause = goals
    .command('pause')
    .argument('<id>', 'the goal')
    .description('start no more tasks of a goal; jobs at work go on');
  bind(io, clientOptions(pause), pauseGoal);

  const rm = goals
    .command('rm')
    .argument('<id>', 'the goal')
    .description('delete a goal and keep its tasks');
  bind(io, clientOptions(rm, { yes: true }), removeGoal);
};
