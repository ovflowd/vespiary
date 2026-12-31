import { MAX_PRIORITY } from '#services/constants.mjs';

import { enc, choice, intArg } from '../arguments.mjs';
import { JOB_MOVES } from '../constants.mjs';
import { bind, clientOptions } from '../context.mjs';
import { projectFilter, withPosition } from '../jobs.mjs';
import { parseProviderSpec } from '../values.mjs';

/** @import { Command } from 'commander' */
/** @import { CommandContext, Io } from '../types.d.ts' */

export const JOB_ID = 'job id (j_...)';

const STATE_CHANGES = /** @type {const} */ ([
  ['cancel', ['rm'], 'cancel a job (queued, or kill a running one)'],
  ['park', [], 'hold a queued job (skipped by the scheduler)'],
  [
    'resume',
    [],
    'deprecated, use again: put a parked or cancelled job back in the queue, keeping its place',
  ],
  [
    'retry',
    [],
    'deprecated, use again: run a failed, parked or cancelled job again (goes to the end of the queue)',
  ],
]);

/**
 * Moves a queued job, noting when it took another job's priority.
 *
 * @param {CommandContext} ctx - The command context
 * @param {string} id - The job
 * @param {string} where - up, down, top or bottom
 * @returns {Promise<void>}
 */
const moveJob = async (ctx, id, where) => {
  const client = await ctx.client();
  const before = await client.get(`/jobs/${enc(id)}`);
  const moved = await client.post(`/jobs/${enc(id)}/move`, { to: where });
  const job = await withPosition(client, moved);
  // Moving past a job of another priority takes that job's priority, which
  // would otherwise go unnoticed.
  const priority =
    job.priority === before.priority
      ? ''
      : ` (priority now ${job.priority}, was ${before.priority})`;

  ctx.out.result(job, () =>
    ctx.out.success(
      `${job.id} moved ${where}: #${job.position ?? '-'}${priority}`
    )
  );
};

/**
 * Cancels every queued (or parked) job after confirming how many.
 *
 * @param {CommandContext} ctx - The command context
 * @returns {Promise<void>}
 */
const clearQueue = async ctx => {
  const state = ctx.opts.state ?? 'queued';
  const client = await ctx.client();
  const project = await projectFilter(client, ctx.opts.project);
  const filter = { state, ...project };
  const { count, expected } = await client.post('/queue/clear', {
    ...filter,
    preview: true,
  });
  const scope = ctx.opts.project
    ? ` of ${ctx.opts.project} (${project.project})`
    : '';

  if (count === 0) {
    ctx.out.result({ cancelled: 0, ids: [] }, () =>
      ctx.out.info(`no ${state} jobs${scope}: nothing to clear`)
    );

    return;
  }

  await ctx.confirm(`Cancel ${count} ${state} job(s)${scope}?`);

  const result = await client.post('/queue/clear', { ...filter, expected });

  ctx.out.result(result, data =>
    ctx.out.success(`cancelled ${data.cancelled} job(s)`)
  );
};

/**
 * Registers `queue cancel`, `park`, `resume` and `retry`.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} queue - The `queue` command
 * @returns {void}
 */
const registerStateChanges = (io, queue) => {
  for (const [name, aliases, description] of STATE_CHANGES) {
    const command = queue
      .command(name)
      .argument('<id>', JOB_ID)
      .description(description);

    for (const alias of aliases) {
      command.alias(alias);
    }

    if (name === 'resume' || name === 'retry') {
      accountOptions(command);
    }
    if (name === 'cancel') {
      command.option(
        '--reason <text>',
        'why (shown in the job and the audit log)'
      );
    }

    bind(io, clientOptions(command), async (ctx, id) => {
      const client = await ctx.client();
      const body =
        name === 'cancel' && ctx.opts.reason
          ? { reason: ctx.opts.reason }
          : accountBody(ctx.opts);
      const job = await client.post(`/jobs/${enc(id)}/${name}`, body);

      ctx.out.result(job, () => ctx.out.success(`${job.id} ${job.state}`));
    });
  }
};

/**
 * Registers `queue rerun`: a finished job's work queued again as a new job.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} queue - The `queue` command
 * @returns {void}
 */
const registerRerun = (io, queue) => {
  const again = queue
    .command('again')
    .option('--start-fresh', 'ignore unfinished work from the previous attempt')
    .argument('<id>', JOB_ID)
    .description('run again, keeping the job when possible');
  bind(io, clientOptions(accountOptions(again)), async (ctx, id) => {
    const client = await ctx.client();
    const result = await client.post(`/jobs/${enc(id)}/run-again`, {
      ...accountBody(ctx.opts),
      ...(ctx.opts.startFresh && { startFresh: true }),
    });
    ctx.out.result(result, () =>
      ctx.out.success(`${result.mode} job ${result.job.id}`)
    );
  });
  const rerun = queue
    .command('rerun')
    .argument('<id>', JOB_ID)
    .description(
      'deprecated, use again: queue a succeeded, failed or cancelled job again as a new job (same project, prompt and options)'
    );

  bind(io, clientOptions(accountOptions(rerun)), async (ctx, id) => {
    const client = await ctx.client();
    const job = await client.post(
      `/jobs/${enc(id)}/rerun`,
      accountBody(ctx.opts)
    );

    ctx.out.result(job, () => {
      ctx.out.success(`${job.id} queued as a rerun of ${id}`);
      if (job.metadata?.rerunIssuesOmitted) {
        ctx.out.warn(
          `Unavailable issue links omitted: ${job.metadata.rerunIssuesOmitted}`
        );
      }
    });
  });
};

/**
 * Registers `queue node`: where a waiting job runs.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} queue - The `queue` command
 * @returns {void}
 */
const registerNode = (io, queue) => {
  const node = queue
    .command('node')
    .argument('<id>', JOB_ID)
    .argument('<node|any>', 'node id, or any')
    .description('choose the node of a waiting job');
  bind(io, clientOptions(node), async (ctx, id, where) => {
    const client = await ctx.client();
    const job = await client.post(`/jobs/${enc(id)}/node`, {
      nodeId: where === 'any' ? null : where,
    });
    ctx.out.result(job, () =>
      ctx.out.success(`${job.id} runs on ${job.nodeAffinity ?? 'any node'}`)
    );
  });
};

/**
 * Registers the commands that change queued jobs: state changes, `rerun`,
 * `move`, `node`, `prio` and `clear`.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} queue - The `queue` command
 * @returns {void}
 */
export const registerQueueChanges = (io, queue) => {
  registerStateChanges(io, queue);
  registerRerun(io, queue);

  const move = queue
    .command('move')
    .argument('<id>', JOB_ID)
    .argument('<where>', JOB_MOVES.join('|'), choice(JOB_MOVES, 'where'))
    .description('reorder a queued job');

  bind(io, clientOptions(move), moveJob);

  const model = queue
    .command('model')
    .option('--effort <level>', 'reasoning effort')
    .argument('<id>', JOB_ID)
    .argument('<provider[:model]>', 'new target', parseProviderSpec)
    .description('change a queued job’s provider and model');
  bind(io, clientOptions(accountOptions(model)), async (ctx, id, spec) => {
    const client = await ctx.client();
    const job = await client.post(`/jobs/${enc(id)}/model`, {
      ...spec,
      ...accountBody(ctx.opts),
      model: spec.model ?? null,
      effort: ctx.opts.effort,
    });
    ctx.out.result(job, () =>
      ctx.out.success(`${job.id} ${job.provider} ${job.model ?? 'default'}`)
    );
  });

  registerNode(io, queue);

  const prio = queue
    .command('prio')
    .alias('priority')
    .argument('<id>', JOB_ID)
    .argument(
      '<priority>',
      '-1000..1000, higher runs first',
      intArg({ min: -MAX_PRIORITY, max: MAX_PRIORITY })
    )
    .description("change a job's priority");

  bind(io, clientOptions(prio), async (ctx, id, priority) => {
    const client = await ctx.client();
    const changed = await client.post(`/jobs/${enc(id)}/priority`, {
      priority,
    });
    const job = await withPosition(client, changed);
    const place = job.position ? `, now #${job.position}` : '';

    ctx.out.result(job, () =>
      ctx.out.success(`${job.id} priority ${job.priority}${place}`)
    );
  });

  const clear = queue
    .command('clear')
    .option('--project <name>', 'only this project')
    .option(
      '--state <state>',
      'queued (default) or parked',
      choice(['queued', 'parked'], 'state')
    )
    .description('cancel every queued (or parked) job');

  bind(io, clientOptions(clear, { yes: true }), clearQueue);
};

/**
 * @param {Command} command - Job command
 * @returns {Command} The command with account selection flags attached.
 */
export const accountOptions = command =>
  command
    .option('--account <id|auto>', 'provider account or automatic selection')
    .option('--account-failover', 'allow another account of the provider');

/**
 * @param {Record<string,any>} opts - Command flags
 * @returns
 * {{ accountId?: string | null; accountFailover?: true }}
 * Account overrides, with null selecting automatic assignment.
 */
export const accountBody = opts => ({
  ...(opts.account && {
    accountId: opts.account === 'auto' ? null : opts.account,
  }),
  ...(opts.accountFailover && { accountFailover: true }),
});
