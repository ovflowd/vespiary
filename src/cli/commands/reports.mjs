import { invalid } from '#core/errors.mjs';
import { USAGE_GROUPS } from '#services/constants.mjs';

import { choice, intArg } from '../arguments.mjs';
import { USAGE_COLUMNS } from '../columns.mjs';
import { DEFAULT_LIMIT } from '../constants.mjs';
import { bind, clientOptions } from '../context.mjs';
import { onInterrupt } from '../interrupt.mjs';
import { fetchLimits, LIMIT_COLUMNS, limitRows } from '../usage-windows.mjs';

/** @import { Command } from 'commander' */
/** @import { Column, CommandContext, Io, Output } from '../types.d.ts' */

/** @type {Column[]} */
const AUDIT_COLUMNS = [
  { key: 'at', format: 'time' },
  { key: 'actor' },
  { key: 'via' },
  { key: 'action' },
  { key: 'target' },
  { key: 'data', max: 70, format: 'said' },
];

/**
 * Prints usage rows and, when there are any, their total.
 *
 * @param {Output} out - The output
 * @param {any} usage - `GET /usage`
 * @returns {void}
 */
const printUsage = (out, usage) => {
  if (usage.by === 'fix') {
    out.table(
      usage.rows,
      [
        ...USAGE_COLUMNS,
        { key: 'attempts' },
        { key: 'passed' },
        { key: 'durationMs' },
      ],
      { empty: 'no first fixes recorded' }
    );
    return;
  }
  out.table(usage.rows, USAGE_COLUMNS, { empty: 'no usage recorded' });

  if (usage.rows.length === 0) {
    return;
  }

  out.line();
  out.table([{ ...usage.totals, key: 'total' }], USAGE_COLUMNS);
};

/**
 * Read an audit page or follow the same filters from a saved cursor.
 * @param {CommandContext} ctx - Audit options and output
 * @returns {Promise<void>}
 */
const readAudit = async ctx => {
  const client = await ctx.client();
  const filters = {
    action: ctx.opts.action,
    actor: ctx.opts.actor,
    search: ctx.opts.search,
    since: ctx.opts.since,
    until: ctx.opts.until,
  };
  if (ctx.opts.follow !== undefined) {
    if (ctx.opts.before) {
      throw invalid('--before cannot be used with --follow');
    }
    using interrupt = onInterrupt();
    const stream = client.stream('/audit/stream', {
      query: {
        ...filters,
        after: ctx.opts.follow === '0' ? undefined : ctx.opts.follow,
      },
      signal: interrupt.signal,
    });
    let seen = 0;
    for await (const event of stream) {
      const entry = JSON.parse(event.data);
      if (ctx.opts.json) {
        ctx.io.stdout.write(`${JSON.stringify(entry)}\n`);
      } else {
        ctx.out.table([entry], AUDIT_COLUMNS);
      }
      seen += 1;
      if (seen === ctx.opts.limit) {
        interrupt.abort();
        break;
      }
    }
    return;
  }
  const body = await client.get('/audit', {
    ...filters,
    limit: ctx.opts.limit ?? DEFAULT_LIMIT,
    before: ctx.opts.before,
  });

  ctx.out.result(body, data =>
    ctx.out.table(data.entries, AUDIT_COLUMNS, { empty: 'no entries' })
  );
};

/**
 * Registers `vespiary usage limits`.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} usage - The `usage` command
 * @returns {void}
 */
const registerLimits = (io, usage) => {
  const limits = usage
    .command('limits')
    .description(
      'the 5-hour and weekly usage windows of each account, as runs last reported them'
    );

  bind(io, clientOptions(limits), async ctx => {
    const client = await ctx.client();
    const records = await fetchLimits(client);

    ctx.out.result({ limits: records }, data =>
      ctx.out.table(limitRows(data.limits), LIMIT_COLUMNS, {
        empty: 'no usage windows reported yet',
      })
    );
  });
};

/**
 * Registers `vespiary usage` and `vespiary audit`.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} program - The root command
 * @returns {void}
 */
export const registerReportCommands = (io, program) => {
  const usage = program
    .command('usage')
    .option(
      '--by <group>',
      USAGE_GROUPS.join('|'),
      choice(USAGE_GROUPS, 'group'),
      'provider'
    )
    .option(
      '--since <when>',
      'ms, ISO date or a duration like 24h, 7d (default 30d)'
    )
    .option('--until <when>', 'ms, ISO date or a duration')
    .description('token usage and cost');

  bind(io, clientOptions(usage), async ctx => {
    const client = await ctx.client();
    const body = await client.get('/usage', {
      by: ctx.opts.by,
      since: ctx.opts.since,
      until: ctx.opts.until,
    });

    ctx.out.result(body, data => printUsage(ctx.out, data));
  });

  registerLimits(io, usage);

  const audit = program
    .command('audit')
    .option(
      '--limit <n>',
      'how many (default 50 for history, unlimited with --follow)',
      intArg({ min: 1, max: 1000 })
    )
    .option('--action <action>', 'only this action, e.g. settings.update')
    .option('--search <text>', 'match actor, action, target or token id')
    .option('--since <date>', 'first UTC day (YYYY-MM-DD)')
    .option('--until <date>', 'last UTC day (YYYY-MM-DD)')
    .option('--actor <actor>', 'only this actor')
    .option(
      '--follow <id>',
      'stream entries after this ID (0 for all retained), until Ctrl-C or --limit'
    )
    .option('--before <id>', 'page: entries older than this id')
    .description('the audit log of admin actions');

  bind(io, clientOptions(audit), readAudit);
};
