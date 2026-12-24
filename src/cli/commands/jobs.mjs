import { InvalidArgumentError } from 'commander';

import { HISTORY_STATES, JOB_STATES } from '#services/constants.mjs';

import { choice, enc, intArg, list } from '../arguments.mjs';
import { SAMPLE_COLUMNS, USAGE_COLUMNS } from '../columns.mjs';
import { DEFAULT_LIMIT, DEFAULT_LOG_TAIL } from '../constants.mjs';
import { bind, clientOptions } from '../context.mjs';
import { escapeLines } from '../format.mjs';
import { registerTree } from '../job-tree.mjs';
import {
  listViewOf,
  followFile,
  printJobTable,
  printPageNote,
  projectFilter,
  fetchProjectNames,
  showJob,
} from '../jobs.mjs';
import { prettyLogs } from '../transcript.mjs';
import { registerJobDiff } from './job-changes.mjs';
import { registerMerge } from './merge-queue.mjs';
import { JOB_ID } from './queue-changes.mjs';
import { registerJobDiscussion } from './references.mjs';

/** @import { Command } from 'commander' */
/** @import { CommandContext, Io } from '../types.d.ts' */

/** @param {CommandContext} ctx - Requested output modes */
const validateLogs = ctx => {
  if (ctx.opts.follow && (ctx.opts.before || ctx.opts.paged)) {
    throw new InvalidArgumentError('cannot follow an older page');
  }

  if (
    ctx.opts.pretty &&
    (ctx.opts.stderr || ctx.opts.setup || (ctx.opts.json && ctx.opts.follow))
  ) {
    throw new InvalidArgumentError(
      '--pretty cannot be combined with --stderr, --setup or --json --follow'
    );
  }
};

/**
 * Prints a job's output, stderr or setup log, or follows it.
 *
 * @param {CommandContext} ctx - The command context
 * @param {string} id - The job
 * @returns {Promise<void>}
 */
const printLogs = async (ctx, id) => {
  validateLogs(ctx);
  const client = await ctx.client();
  let kind = 'output';
  if (ctx.opts.stderr) {
    kind = 'log';
  } else if (ctx.opts.setup) {
    kind = 'setup';
  }

  const tail = ctx.opts.tail ?? DEFAULT_LOG_TAIL;
  const path = `/jobs/${enc(id)}/${kind}`;

  /** @type {ReturnType<typeof prettyLogs>|undefined} */
  let pretty;
  if (ctx.opts.pretty && kind === 'output' && !ctx.opts.json) {
    const job = await client.get(`/jobs/${enc(id)}`);
    pretty = prettyLogs(
      job.provider,
      text => ctx.io.stdout.write(text),
      ctx.io.stdout.isTTY ? ctx.out.style : undefined
    );
  }

  if (ctx.opts.follow) {
    await followFile(ctx, { client, path, tail }, pretty);
    pretty?.('', true);

    return;
  }

  if (ctx.opts.before || ctx.opts.paged) {
    const page = await client.get(path, {
      tail,
      paged: 1,
      before: ctx.opts.before,
    });
    ctx.out.result(page, data => {
      if (pretty) {
        pretty(data.text, true);
      } else {
        ctx.io.stdout.write(escapeLines(data.text));
      }
    });
    return;
  }
  const text = await client.get(path, { tail });

  if (ctx.opts.json) {
    ctx.out.result({ id, kind, text });
  } else if (pretty) {
    pretty(String(text), true);
  } else {
    ctx.io.stdout.write(escapeLines(String(text)));
  }
};

/**
 * Registers `jobs ls`, `jobs show` and `jobs push`.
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
    .option('--search <text>', 'search title, prompt, id or branch')
    .option(
      '--limit <n>',
      'how many (default 50)',
      intArg({ min: 1, max: 1000 })
    )
    .option(
      '--offset <n>',
      'skip matching entries',
      intArg({ min: 0, max: 2147483647 })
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
      view: listViewOf(ctx),
      state: ctx.opts.state,
      project: ctx.opts.project,
      q: ctx.opts.search,
      limit: ctx.opts.limit ?? DEFAULT_LIMIT,
      offset: ctx.opts.offset,
      before: ctx.opts.before,
      after: ctx.opts.after,
    });
    const names = await fetchProjectNames(client);

    ctx.out.result(body, data => {
      printJobTable(ctx.out, { jobs: data.jobs, names });
      printPageNote(ctx.out, data);
    });
  });

  const push = jobs
    .command('push')
    .argument('<id>', JOB_ID)
    .description("push a finished job's existing commit");
  bind(io, clientOptions(push), async (ctx, id) => {
    const client = await ctx.client();
    const job = await client.post(`/jobs/${enc(id)}/push`, {});
    ctx.out.result(job, () => ctx.out.success(`Pushed ${job.branch}`));
  });

  registerTree(io, jobs);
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

  if (ctx.opts.all) {
    const scope = await projectFilter(client, ctx.opts.project);
    const matching = {
      all: /** @type {const} */ (true),
      ...scope,
      ...(ctx.opts.state ? { state: ctx.opts.state } : {}),
    };

    filter = matching;
  }

  const { count, expected } = await client.post('/jobs/delete', {
    ...filter,
    preview: true,
  });
  const scope =
    'project' in filter && filter.project
      ? ` of project ${ctx.opts.project} (${filter.project})`
      : '';

  if (count === 0) {
    ctx.out.result({ deleted: 0, ids: [] }, () =>
      ctx.out.info('no finished jobs match: nothing to delete')
    );

    return;
  }

  await ctx.confirm(
    `Delete ${count} finished job(s)${scope} and their logs and results?`
  );

  const result = await client.post('/jobs/delete', { ...filter, expected });

  ctx.out.result(result, data => {
    ctx.out.success(`deleted ${data.deleted} job(s)`);

    // The server skips named jobs that are unknown or not finished.
    if (!ctx.opts.all && data.deleted < ids.length) {
      ctx.out.info(
        `skipped ${ids.length - data.deleted}: unknown or not finished`
      );
    }
  });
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
    .option('--pretty', 'render agent output as a transcript')
    .option(
      '--before <byte>',
      'read before a byte cursor',
      intArg({ min: 1, max: Number.MAX_SAFE_INTEGER })
    )
    .option('--paged', 'include the previous byte cursor')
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

    const shown = escapeLines(String(text));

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
  registerMerge(io, program);
  const jobs = program
    .command('jobs')
    .description('jobs in every state: history, logs, results, usage');

  for (const action of ['pause', 'resume', 'cancel']) {
    const command = jobs
      .command(`${action}-autopilot`)
      .argument('<id>', JOB_ID)
      .description(`${action} the review loop for this work`);
    bind(io, clientOptions(command), async (ctx, id) => {
      const client = await ctx.client();
      const result = await client.post(`/jobs/${enc(id)}/review-loop`, {
        action,
      });
      ctx.out.result(result);
    });
  }
  const stop = jobs
    .command('stop-autopilot')
    .argument('<id>', JOB_ID)
    .description('stop future automatic review rounds for this work');
  bind(io, clientOptions(stop), async (ctx, id) => {
    const client = await ctx.client();
    const result = await client.post(`/jobs/${enc(id)}/stop-autopilot`, {});
    ctx.out.result(result, () => ctx.out.success('Review autopilot stopped'));
  });
  registerListing(io, jobs);
  registerJobDiscussion(io, jobs);
  registerDelete(io, jobs);
  registerOutput(io, jobs);
  registerJobDiff(io, jobs);
  registerResources(io, jobs);
};
