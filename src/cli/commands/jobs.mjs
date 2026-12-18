import { InvalidArgumentError } from 'commander';

import { HISTORY_STATES, JOB_STATES } from '#services/constants.mjs';

import { choice, enc, intArg, list } from '../arguments.mjs';
import { SAMPLE_COLUMNS, USAGE_COLUMNS } from '../columns.mjs';
import { DEFAULT_LIMIT, DEFAULT_LOG_TAIL } from '../constants.mjs';
import { bind, clientOptions } from '../context.mjs';
import {
  followFile,
  printJobTable,
  printPageNote,
  fetchProjectNames,
  showJob,
} from '../jobs.mjs';
import { JOB_ID } from './queue-changes.mjs';

/** @import { Command } from 'commander' */
/** @import { Client, CommandContext, Io } from '../types.d.ts' */

/**
 * Prints a job's output, stderr or setup log, or follows it.
 *
 * @param {CommandContext} ctx - The command context
 * @param {string} id - The job
 * @returns {Promise<void>}
 */
const printLogs = async (ctx, id) => {
  const client = await ctx.client();
  let kind = 'output';
  if (ctx.opts.stderr) {
    kind = 'log';
  } else if (ctx.opts.setup) {
    kind = 'setup';
  }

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
      '--search <text>',
      'only jobs whose title, prompt, id or branch contains this'
    )
    .option(
      '--limit <n>',
      'how many (default 50)',
      intArg({ min: 1, max: 1000 })
    )
    .option('--before <id>', 'page: jobs older than this id')
    .option('--after <id>', 'page: jobs newer than this id')
    .description('list jobs, newest first');

  bind(io, clientOptions(ls), async ctx => {
    for (const state of ctx.opts.state ?? []) {
      choice(JOB_STATES, 'state')(state);
    }

    if (ctx.opts.before && ctx.opts.after) {
      throw new InvalidArgumentError('pass --before or --after, not both');
    }

    const client = await ctx.client();
    const body = await client.get('/jobs', {
      state: ctx.opts.state,
      project: ctx.opts.project,
      q: ctx.opts.search,
      limit: ctx.opts.limit ?? DEFAULT_LIMIT,
      before: ctx.opts.before,
      after: ctx.opts.after,
    });
    const names = await fetchProjectNames(client);

    ctx.out.result(body, data => {
      printJobTable(ctx.out, { jobs: data.jobs, names });
      printPageNote(ctx.out, data);
    });
  });

  const show = jobs
    .command('show')
    .argument('<id>', JOB_ID)
    .description('show one job');

  bind(io, clientOptions(show), (ctx, id) => showJob(ctx, `/jobs/${enc(id)}`));
};

/**
 * Deletes finished jobs from the history after confirming how many: the ids
 * given (one goes through `DELETE /jobs/:id`), or with `--all` every one
 * matching `--project` and `--state`.
 *
 * @param {CommandContext} ctx - The command context
 * @param {string[]} named - The jobs named
 * @returns {Promise<void>}
 */
const deleteJobs = async (ctx, named) => {
  // A repeated id is one job: counting it twice would report it as skipped.
  const ids = [...new Set(named)];
  if (Boolean(ctx.opts.all) === ids.length > 0) {
    throw new InvalidArgumentError('name the jobs to delete, or pass --all');
  }

  if (!ctx.opts.all && (ctx.opts.project || ctx.opts.state)) {
    throw new InvalidArgumentError('--project and --state need --all');
  }

  for (const state of ctx.opts.state ?? []) {
    choice(HISTORY_STATES, 'state')(state);
  }

  const client = await ctx.client();

  if (ids.length === 1) {
    await ctx.confirm(`Delete job ${ids[0]} and its logs and result?`);

    const result = await client.delete(`/jobs/${enc(String(ids[0]))}`);

    ctx.out.result(result, () => ctx.out.success(`deleted ${ids[0]}`));

    return;
  }

  /** @type {{ ids: string[] } | { all: true, project?: string, state?: string[] }} */
  let filter = { ids };
  let count = ids.length;

  if (ctx.opts.all) {
    const matching = {
      all: /** @type {const} */ (true),
      ...(ctx.opts.project ? { project: ctx.opts.project } : {}),
      ...(ctx.opts.state ? { state: ctx.opts.state } : {}),
    };

    filter = matching;
    count = await countMatching(client, matching);
  }

  if (count === 0) {
    ctx.out.result({ deleted: 0, ids: [] }, () =>
      ctx.out.info('no finished jobs match: nothing to delete')
    );

    return;
  }

  await ctx.confirm(
    `Delete ${count} finished job(s) and their logs and results?`
  );

  const result = await client.post('/jobs/delete', filter);

  ctx.out.result(result, data => {
    ctx.out.success(`deleted ${data.deleted} job(s)`);

    // The server skips named jobs that are unknown or not finished.
    if (!ctx.opts.all && data.deleted < count) {
      ctx.out.info(`skipped ${count - data.deleted}: unknown or not finished`);
    }

    // `--all` deletes what matches when it runs, so jobs that finished since
    // the count go too: say so rather than leave the numbers disagreeing.
    if (ctx.opts.all && data.deleted > count) {
      ctx.out.info(
        `${data.deleted - count} of them finished after the count was confirmed`
      );
    }
  });
};

/**
 * How many finished jobs a delete filter matches.
 *
 * @param {Client} client - The daemon
 * @param {{ project?: string, state?: string[] }} filter - The filter
 * @returns {Promise<number>} The count
 */
const countMatching = async (client, filter) => {
  const page = await client.get('/jobs', {
    project: filter.project,
    state: filter.state ?? [...HISTORY_STATES],
    limit: 1,
  });

  return page.total;
};

/**
 * Registers `jobs rm`.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} jobs - The `jobs` command
 * @returns {void}
 */
const registerDelete = (io, jobs) => {
  const rm = jobs
    .command('rm')
    .alias('delete')
    .argument('[ids...]', 'finished job ids (j_...)')
    .option('--all', 'every finished job matching --project and --state')
    .option('--project <name>', 'with --all: only this project')
    .option(
      '--state <states>',
      'with --all: comma-separated succeeded, failed, cancelled',
      list
    )
    .description('delete succeeded, failed or cancelled jobs from the history');

  bind(io, clientOptions(rm, { yes: true }), deleteJobs);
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
      '--setup',
      "the project's setup command's log instead of the agent's output"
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
 * Registers `vespiary merge-queue`: jobs in every state.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} program - The root command
 * @returns {void}
 */
const registerMerge = (io, program) => {
  const merge = program
    .command('merge-queue')
    .description('manage reviewed work and owner approvals');
  registerPolicy(io, merge);
  for (const action of MERGE_ACTIONS) {
    const cmd = merge.command(action).description(`${action} merge queue`);
    if (action !== 'ls') {
      cmd.argument('<id>', 'job or project ID');
    }
    cmd
      .option('--base <branch>', 'configured target branch')
      .option('--candidate <sha>', 'commit to approve')
      .option(
        '--hours <hours>',
        'standing approval lifetime',
        intArg({ min: 1, max: 168 })
      )
      .option(
        '--priority <number>',
        'higher goes first',
        intArg({ min: -1000, max: 1000 })
      )
      .option('--depends <ids>', 'comma-separated job IDs');
    bind(io, clientOptions(cmd), async (ctx, id) => {
      const client = await ctx.client();
      let response;
      if (action === 'ls') {
        response = await client.get('/merge-queue');
      } else {
        response = await client.post('/merge-queue', {
          id,
          action,
          priority: ctx.opts.priority,
          depends: ctx.opts.depends?.split(','),
          hours: ctx.opts.hours,
          candidate: ctx.opts.candidate,
          base: ctx.opts.base,
        });
      }
      ctx.out.result(response, data =>
        ctx.out.line(JSON.stringify(data, null, 2))
      );
    });
  }
};
/**
 * Registers `vespiary jobs`: jobs in every state.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} program - The root command
 * @returns {void}
 */
export const registerJobCommands = (io, program) => {
  registerMerge(io, program);
  const jobs = program
    .command('jobs')
    .description('jobs in every state: history, logs, results, usage');

  registerListing(io, jobs);
  registerDelete(io, jobs);
  registerOutput(io, jobs);
  registerResources(io, jobs);
};

/** @param {Io} io - Streams
 * @param {Command} merge - Queue command */
function registerPolicy(io, merge) {
  const settings = merge
    .command('settings')
    .description('read or patch merge queue defaults or project overrides')
    .option('--project <id>', 'Git project')
    .argument('[json]', 'settings patch as JSON');
  bind(io, clientOptions(settings), async (ctx, raw) => {
    const client = await ctx.client();
    const patch = raw === undefined ? undefined : JSON.parse(raw);
    if (
      raw !== undefined &&
      (!patch || typeof patch !== 'object' || Array.isArray(patch))
    ) {
      throw new InvalidArgumentError('Expected a JSON object');
    }
    let value;
    if (ctx.opts.project) {
      const url = `/projects/${enc(ctx.opts.project)}`;
      const project = await client.get(url);
      const overrides = project.providerOverrides;
      value = overrides.mergeQueue ?? {};
      if (patch) {
        value = { ...value, ...patch };
        await client.patch(url, {
          providerOverrides: { ...overrides, mergeQueue: value },
        });
      }
    } else {
      let entry;
      if (patch) {
        entry = await client.patch('/settings/mergeQueue', patch);
      } else {
        entry = await client.get('/settings/mergeQueue');
      }
      value = entry.value;
    }
    ctx.out.result(value, data => ctx.out.line(JSON.stringify(data, null, 2)));
  });
}

const MERGE_ACTIONS = [
  'ls',
  'add',
  'up',
  'down',
  'priority',
  'approve',
  'remove',
  'retry',
  'pause',
  'resume',
  'grant',
  'revoke',
  'automatic',
  'manual',
  'fix',
];
