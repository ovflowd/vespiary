import { JOB_STATES } from '#services/constants.mjs';

import { choice, enc, intArg, list } from '../arguments.mjs';
import { SAMPLE_COLUMNS, USAGE_COLUMNS } from '../columns.mjs';
import { DEFAULT_LIMIT, DEFAULT_LOG_TAIL } from '../constants.mjs';
import { bind, clientOptions } from '../context.mjs';
import {
  followFile,
  printJobTable,
  fetchProjectNames,
  showJob,
} from '../jobs.mjs';
import { JOB_ID } from './queue-changes.mjs';

/** @import { Command } from 'commander' */
/** @import { CommandContext, Io } from '../types.d.ts' */

/**
 * Prints a job's output or stderr log, or follows it.
 *
 * @param {CommandContext} ctx - The command context
 * @param {string} id - The job
 * @returns {Promise<void>}
 */
const printLogs = async (ctx, id) => {
  const client = await ctx.client();
  const kind = ctx.opts.stderr ? 'log' : 'output';
  const tail = ctx.opts.tail ?? DEFAULT_LOG_TAIL;
  const path = `/jobs/${enc(id)}/${kind}`;

  if (ctx.opts.follow) {
    await followFile(ctx, { client, path, tail });

    return;
  }

  const text = await client.get(path, { tail });

  if (ctx.opts.json) {
    ctx.out.result({ id, kind, text });
  } else {
    ctx.io.stdout.write(String(text));
  }
};

/**
 * Registers `jobs ls` and `jobs show`.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} jobs - The `jobs` command
 * @returns {void}
 */
const registerListing = (io, jobs) => {
  const ls = jobs
    .command('ls')
    .alias('list')
    .option('--state <states>', 'comma-separated states', list)
    .option('--project <name>', 'only this project')
    .option(
      '--limit <n>',
      'how many (default 50)',
      intArg({ min: 1, max: 1000 })
    )
    .option('--before <id>', 'page: jobs older than this id')
    .description('list jobs, newest first');

  bind(io, clientOptions(ls), async ctx => {
    for (const state of ctx.opts.state ?? []) {
      choice(JOB_STATES, 'state')(state);
    }

    const client = await ctx.client();
    const body = await client.get('/jobs', {
      state: ctx.opts.state,
      project: ctx.opts.project,
      limit: ctx.opts.limit ?? DEFAULT_LIMIT,
      before: ctx.opts.before,
    });
    const names = await fetchProjectNames(client);

    ctx.out.result(body, data =>
      printJobTable(ctx.out, { jobs: data.jobs, names })
    );
  });

  const show = jobs
    .command('show')
    .argument('<id>', JOB_ID)
    .description('show one job');

  bind(io, clientOptions(show), (ctx, id) => showJob(ctx, `/jobs/${enc(id)}`));
};

/**
 * Registers `jobs logs` and `jobs result`.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} jobs - The `jobs` command
 * @returns {void}
 */
const registerOutput = (io, jobs) => {
  const logs = jobs
    .command('logs')
    .argument('<id>', JOB_ID)
    .option('-f, --follow', 'keep streaming until the job finishes')
    .option(
      '--stderr',
      "the agent's stderr log instead of its JSON output stream"
    )
    .option(
      '-n, --tail <lines>',
      'lines to show (default 200)',
      intArg({ min: 0, max: 100_000 })
    )
    .description("print a job's output");

  bind(io, clientOptions(logs), printLogs);

  const result = jobs
    .command('result')
    .argument('<id>', JOB_ID)
    .description("print a job's result");

  bind(io, clientOptions(result), async (ctx, id) => {
    const client = await ctx.client();
    const text = await client.get(`/jobs/${enc(id)}/result`);

    if (ctx.opts.json) {
      ctx.out.result({ id, result: text });

      return;
    }

    const shown = String(text);

    ctx.io.stdout.write(shown.endsWith('\n') ? shown : `${shown}\n`);
  });
};

/**
 * Registers `jobs samples` and `jobs usage`.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} jobs - The `jobs` command
 * @returns {void}
 */
const registerResources = (io, jobs) => {
  const samples = jobs
    .command('samples')
    .argument('<id>', JOB_ID)
    .option(
      '--limit <n>',
      'most recent samples',
      intArg({ min: 1, max: 10_000 })
    )
    .description('CPU, memory and worktree size of a job over time');

  bind(io, clientOptions(samples), async (ctx, id) => {
    const client = await ctx.client();
    const body = await client.get(`/jobs/${enc(id)}/samples`, {
      limit: ctx.opts.limit,
    });

    ctx.out.result(body, data =>
      ctx.out.table(data.samples, SAMPLE_COLUMNS, { empty: 'no samples yet' })
    );
  });

  const usage = jobs
    .command('usage')
    .argument('<id>', JOB_ID)
    .description('tokens and cost of a job');

  bind(io, clientOptions(usage), async (ctx, id) => {
    const client = await ctx.client();
    const body = await client.get(`/jobs/${enc(id)}/usage`);

    ctx.out.result(body, data => {
      ctx.out.pairs(Object.entries(data.totals ?? {}));
      ctx.out.line();
      ctx.out.table(data.byModel ?? [], USAGE_COLUMNS);
    });
  });
};

/**
 * Registers `vespiary jobs`: jobs in every state.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} program - The root command
 * @returns {void}
 */
export const registerJobCommands = (io, program) => {
  const jobs = program
    .command('jobs')
    .description('jobs in every state: history, logs, results, usage');

  registerListing(io, jobs);
  registerOutput(io, jobs);
  registerResources(io, jobs);
};
