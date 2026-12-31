import { MAX_JOB_ATTEMPTS } from '#config/constants.mjs';
import { invalid } from '#core/errors.mjs';
import {
  JOB_STATES,
  MAX_PRIORITY,
  QUEUE_LIST_LIMIT,
} from '#services/constants.mjs';

import { choice, collect, enc, examples, intArg } from '../arguments.mjs';
import { QUEUE_TITLE_LENGTH } from '../constants.mjs';
import { bind, clientOptions } from '../context.mjs';
import { readValueArg } from '../input.mjs';
import {
  listViewOf,
  printJobTable,
  fetchProjectNames,
  showJob,
} from '../jobs.mjs';
import { parseProviderSpec } from '../values.mjs';
import { accountBody, JOB_ID, registerQueueChanges } from './queue-changes.mjs';

/** @import { Command } from 'commander' */
/** @import { CommandContext, Io } from '../types.d.ts' */

/**
 * The provider and model fields of a new job.
 *
 * @param {{ provider: string, model: string | null } | undefined} spec - The
 * `--provider` value
 * @returns {Record<string, string>} The fields, empty without `--provider`
 */
const providerFields = spec => {
  if (!spec) {
    return {};
  }

  return spec.model
    ? { provider: spec.provider, model: spec.model }
    : { provider: spec.provider };
};

/**
 * @param {Record<string, any>} opts - The parsed options
 * @returns {Record<string, unknown>} What `--after-landed` asks for
 */
const waitFields = opts =>
  opts.afterLanded ? { dependsOn: opts.afterLanded, startAfter: 'landed' } : {};

/**
 * The optional job fields the flags set.
 *
 * @param {Record<string, any>} opts - The parsed options
 * @returns {Record<string, unknown>} The fields given
 */
const optionalFields = opts => ({
  parent: opts.parent,
  followUpOf: opts.followUpOf,
  ...(opts.reviewOf ? { kind: 'review', parentId: opts.reviewOf } : {}),
  ...waitFields(opts),
  ...providerFields(opts.provider),
  ...accountBody(opts),
  effort: opts.effort,
  ...(opts.issue || opts.board || opts.milestone
    ? {
        links: {
          issues: opts.issue,
          board: opts.board,
          milestone: opts.milestone,
        },
      }
    : {}),
  ...(opts.priority === undefined ? {} : { priority: opts.priority }),
  ...(opts.mode ? { mode: opts.mode } : {}),
  ...(opts.label ? { labels: opts.label } : {}),
  ...((opts.cpuCores !== undefined || opts.cpuAffinity !== undefined) && {
    cpu: { cores: opts.cpuCores, affinity: opts.cpuAffinity },
  }),
  ...(opts.gpu ? { gpu: true } : {}),
  ...(opts.baseRef ? { baseRef: opts.baseRef } : {}),
  ...(opts.branch ? { branch: opts.branch } : {}),
  ...(opts.node ? { nodeAffinity: opts.node } : {}),
  ...(opts.maxAttempts ? { maxAttempts: opts.maxAttempts } : {}),
});

/**
 * Enqueues a job from a prompt argument, a file or stdin.
 *
 * @param {CommandContext} ctx - The command context
 * @param {string | undefined} promptArg - The prompt, `-` or `@file`
 * @returns {Promise<void>}
 */
const addJob = async (ctx, promptArg) => {
  const prompt = await readValueArg(ctx.io, promptArg ?? '-');

  if (!prompt.trim()) {
    throw invalid('the prompt is empty');
  }

  const firstLine = prompt.trim().split('\n')[0] ?? '';
  const title = ctx.opts.title ?? firstLine.slice(0, QUEUE_TITLE_LENGTH);
  const client = await ctx.client();
  const job = await client.post('/queue', {
    project: ctx.opts.project,
    title,
    prompt,
    ...optionalFields(ctx.opts),
  });

  const base = job.baseRef ? ` (from ${job.baseRef})` : '';
  ctx.out.result(job, () =>
    ctx.out.success(`queued ${job.id}: ${job.title}${base}`)
  );
};

/**
 * Registers `queue add`.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} queue - The `queue` command
 * @returns {void}
 */
const registerAdd = (io, queue) => {
  const add = queue
    .command('add')
    .option('--parent <id>', 'create a sub-job')
    .option('--follow-up-of <id>', 'queue independent work')
    .argument('[prompt]', 'the task; - reads stdin, @file reads a file')
    .requiredOption('-p, --project <name>', 'project name')
    .option(
      '-t, --title <title>',
      'short title (default: first line of the prompt)'
    )
    .option(
      '--priority <n>',
      'higher runs first (-1000..1000)',
      intArg({ min: -MAX_PRIORITY, max: MAX_PRIORITY })
    )
    .option('--effort <level>', 'reasoning effort')
    .option('--issue <ref>', 'link an issue (repeatable)', collect)
    .option('--board <ref>', 'link an issue board or project')
    .option('--milestone <ref>', 'link a milestone')
    .option('--account <id|auto>', 'provider account or automatic selection')
    .option('--account-failover', 'allow another account of the provider')
    .option(
      '--provider <provider[:model]>',
      'agent for this job (default: swarm.provider)',
      parseProviderSpec
    )
    .option(
      '--mode <mode>',
      'rw (worktree on a branch) or ro (read-only)',
      choice(['rw', 'ro'], 'mode')
    )
    .option('--label <label>', 'node label the job needs (repeatable)', collect)
    .option(
      '--gpu',
      "run on a GPU node; its containers get the GPU (the 'gpu' label)"
    )
    .option('--base-ref <ref>', 'branch, tag or commit to start from')
    .option(
      '--branch <name>',
      'branch to create (default: vespiary/<job-id>, custom pushes require project jobBranchPatterns)'
    )
    .option(
      '--max-attempts <n>',
      'retries before parking',
      intArg({ min: 1, max: MAX_JOB_ATTEMPTS })
    )
    .option(
      '--review-of <job-id>',
      'review the recorded commit read-only (no --branch or --mode rw)'
    )
    .description('enqueue a job');

  placementOptions(add);
  examples(add, [
    'vespiary queue add -p web "Fix the flaky login test"',
    "vespiary queue add -p web --mode ro --title 'Audit deps' @task.md",
    'git diff | vespiary queue add -p web -',
  ]);
  bind(io, clientOptions(add), addJob);
};

/**
 * Registers `vespiary queue` and its subcommands.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} program - The root command
 * @returns {void}
 */
export const registerQueueCommands = (io, program) => {
  const queue = program.command('queue').description("the swarm's job queue");
  const ls = queue
    .command('ls')
    .alias('list')
    .option(
      '--state <state>',
      'only this state (default: queued, leased, running and parked)',
      choice(JOB_STATES, 'state')
    )
    .option('--project <name>', 'only this project')
    .option('--after <cursor>', 'continue from the previous page’s next cursor')
    .option(
      '--limit <n>',
      'maximum jobs',
      intArg({ min: 1, max: QUEUE_LIST_LIMIT })
    )
    .option(
      '--search <text>',
      'only jobs whose title, prompt, id or branch contains this'
    )
    .description('list waiting, running and parked jobs in scheduling order');

  bind(io, clientOptions(ls), async ctx => {
    const client = await ctx.client();
    const body = await client.get('/queue', {
      view: listViewOf(ctx),
      state: ctx.opts.state,
      project: ctx.opts.project,
      q: ctx.opts.search,
      after: ctx.opts.after,
      limit: ctx.opts.limit,
    });
    const names = await fetchProjectNames(client);

    ctx.out.result(body, data =>
      printJobTable(ctx.out, { jobs: data.jobs, names, position: true })
    );
  });

  registerAdd(io, queue);

  const show = queue
    .command('show')
    .argument('<id>', JOB_ID)
    .description('show one job');

  bind(io, clientOptions(show), (ctx, id) => showJob(ctx, `/jobs/${enc(id)}`));
  registerQueueChanges(io, queue);
};

/** @param {Command} add - Enqueue command */
function placementOptions(add) {
  add.option(
    '--after-landed <job-id>',
    'start once the work of this job has landed (repeatable)',
    collect
  );
  add.option('--node <id>', 'run only on this node');
  add
    .option(
      '--cpu-cores <cores>',
      'CPU cores for this job, capped by the node',
      Number
    )
    .option('--cpu-affinity <list>', 'allowed CPUs, such as 0-3,6');
}
