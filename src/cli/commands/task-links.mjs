import { invalid } from '#core/errors.mjs';

import { enc, intArg } from '../arguments.mjs';
import { bind, clientOptions } from '../context.mjs';
import { tell } from '../output.mjs';
import { printTasks } from './planned-tasks.mjs';

/** @import { Command } from 'commander' */
/** @import { Column, CommandContext, Io } from '../types.d.ts' */

const PATH = '/tasks/planned';

/** @type {Column[]} */
const JOB_COLUMNS = [
  { key: 'id' },
  { key: 'state' },
  {
    key: 'linked',
    /**
     * @param {any} row - A job of a task
     * @returns {string} The cell
     */
    get: row => (row.linked ? 'linked' : 'started'),
  },
  { key: 'title', max: 80 },
];

/** @type {Column[]} */
const CANDIDATE_COLUMNS = [
  { key: 'id' },
  { key: 'state' },
  { key: 'title', max: 80 },
];

/** @type {Column[]} */
const ISSUE_COLUMNS = [
  {
    key: 'issue',
    /**
     * @param {any} row - An open issue
     * @returns {string} The cell
     */
    get: row => `#${row.key}`,
  },
  {
    key: 'task',
    /**
     * @param {any} row - An open issue
     * @returns {string} The cell
     */
    get: row => row.taskId ?? '',
  },
  { key: 'title', max: 80 },
];

/**
 * @param {CommandContext} ctx - The command context
 * @param {any} body - A task with its jobs
 */
const printJobs = (ctx, body) => {
  const { task } = body;
  ctx.out.result(body, () =>
    ctx.out.table(task.jobs, JOB_COLUMNS, {
      empty: `${task.title}: no jobs`,
    })
  );
};

/**
 * @param {CommandContext} ctx - The command context
 * @param {string} id - The task
 * @returns {Promise<void>}
 */
const showTask = async (ctx, id) => {
  const client = await ctx.client();
  const body = await client.get(`${PATH}/${enc(id)}`);

  printJobs(ctx, body);
};

/**
 * @param {CommandContext} ctx - The command context
 * @param {string} id - The task
 * @returns {Promise<void>}
 */
const listCandidates = async (ctx, id) => {
  const client = await ctx.client();
  const body = await client.get(`${PATH}/${enc(id)}/jobs`, {
    q: ctx.opts.search,
    page: ctx.opts.page,
  });

  ctx.out.result(body, () => {
    ctx.out.table(body.jobs, CANDIDATE_COLUMNS, { empty: 'no jobs to link' });

    if (body.more) {
      ctx.out.line(`More on --page ${body.page + 1}.`);
    }
  });
};

/**
 * @param {CommandContext} ctx - The command context
 * @param {string} id - The task
 * @param {string} job - The job
 * @returns {Promise<void>}
 */
const linkJob = async (ctx, id, job) => {
  const client = await ctx.client();
  const body = await client.post(`${PATH}/${enc(id)}/jobs`, { job });

  printJobs(ctx, body);
};

/**
 * @param {CommandContext} ctx - The command context
 * @param {string} id - The task
 * @param {string} job - The job
 * @returns {Promise<void>}
 */
const unlinkJob = async (ctx, id, job) => {
  const client = await ctx.client();
  const body = await client.delete(`${PATH}/${enc(id)}/jobs/${enc(job)}`);

  printJobs(ctx, body);
};

/**
 * @param {CommandContext} ctx - The command context
 * @returns {Promise<void>}
 */
const listIssues = async ctx => {
  const client = await ctx.client();
  const body = await client.get(`${PATH}/issues`, {
    project: ctx.opts.project,
    q: ctx.opts.search,
    page: ctx.opts.page,
  });

  ctx.out.result(body, () => {
    ctx.out.table(body.issues, ISSUE_COLUMNS, { empty: 'no open issues' });

    if (body.more) {
      ctx.out.line(`More on --page ${body.page + 1}.`);
    }
  });
};

/**
 * @param {CommandContext} ctx - The command context
 * @param {string} issue - `#12` or its address
 * @returns {Promise<void>}
 */
const addIssue = async (ctx, issue) => {
  const client = await ctx.client();
  const body = await client.post(`${PATH}/issues`, {
    project: ctx.opts.project,
    issue,
  });

  await printTasks(ctx, body, [body.task]);
};

/**
 * @param {CommandContext} ctx - Interactive terminal
 * @param {string} id - Task to publish
 */
const makeIssue = async (ctx, id) => {
  if (!ctx.interactive || ctx.opts.json) {
    throw invalid(
      'Making an issue needs a terminal and no --json so you can review and confirm it.'
    );
  }
  const client = await ctx.client();
  const path = `${PATH}/${enc(id)}/issue`;
  const { preview } = await client.get(path);
  tell(ctx, `Repository (${preview.visibility}): ${preview.repository}`);
  if (preview.visibility === 'public') {
    tell(ctx, 'Anyone can read this issue.');
  }
  tell(ctx, `Title: ${preview.title}`);
  tell(ctx, 'Text:');
  for (const line of preview.body.split('\n')) {
    tell(ctx, `  ${line}`);
  }
  await ctx.confirm(
    `Publish this issue to the ${preview.visibility} repository?`
  );
  const { task } = await client.post(path, {
    confirm: true,
    digest: preview.digest,
  });
  tell(ctx, `Linked issue: ${task.issue.url}`);
};

/**
 * Adds the commands for the jobs of a task, and for tasks from issues.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} tasks - The `tasks` command
 * @returns {void}
 */
export const registerTaskLinkCommands = (io, tasks) => {
  const show = tasks
    .command('show')
    .argument('<id>', 'the task, from tasks planned')
    .description('list the jobs of a task');
  bind(io, clientOptions(show), showTask);

  const jobs = tasks
    .command('candidates')
    .argument('<id>', 'the task')
    .option('--search <text>', 'search titles and ids')
    .option('--page <n>', 'the page', intArg({ min: 1, max: 10000 }))
    .description('list the jobs that can be linked to a task');
  bind(io, clientOptions(jobs), listCandidates);

  const link = tasks
    .command('link')
    .argument('<id>', 'the task')
    .argument('<job>', 'a job of its project')
    .description('add a job to a task, which then follows its state');
  bind(io, clientOptions(link), linkJob);

  const unlink = tasks
    .command('unlink')
    .argument('<id>', 'the task')
    .argument('<job>', 'a linked job')
    .description('take a linked job out of a task');
  bind(io, clientOptions(unlink), unlinkJob);

  const issues = tasks
    .command('issues')
    .requiredOption('--project <name>', 'whose repository')
    .option('--search <text>', 'search them, or give a number')
    .option('--page <n>', 'the page', intArg({ min: 1, max: 50 }))
    .description('list the open issues of a project');
  bind(io, clientOptions(issues), listIssues);

  const make = tasks
    .command('make-issue')
    .argument('<id>', 'the task')
    .description('preview, publish and link an issue from a task');
  bind(io, clientOptions(make), makeIssue);

  const add = tasks
    .command('add-issue')
    .argument('<issue>', 'an open issue, such as 12 or #12, or its address')
    .requiredOption('--project <name>', 'where it belongs')
    .description('add an open issue as a task');
  bind(io, clientOptions(add), addIssue);
};
