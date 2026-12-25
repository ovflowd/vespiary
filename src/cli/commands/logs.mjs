import { InvalidArgumentError } from 'commander';

import { matchNode } from '#core/node-name.mjs';
import {
  entryOfStreamEvent,
  LOG_CATEGORIES,
  LOG_LEVEL_NAMES,
  LOG_LEVELS,
} from '#services/log-levels.mjs';
import { gateFailureSummary } from '#web/lib/gate-failure.mjs';

import { choice, enc, intArg, list } from '../arguments.mjs';
import { bind, clientOptions } from '../context.mjs';
import { onInterrupt } from '../interrupt.mjs';

/** @import { Command } from 'commander' */
/** @import { Client, CommandContext, Io } from '../types.d.ts' */

/** The longest summary a line shows. */
const SUMMARY_MAX = 120;

/** The colour of each level a line shows. */
const LEVEL_STYLES = /** @type {Record<string, string>} */ ({
  debug: 'dim',
  notice: 'cyan',
  warning: 'yellow',
  error: 'red',
  critical: 'red',
});

/**
 * What an entry says in a few words: its text, message, title or error, else
 * its data.
 *
 * @param {any} entry - A log entry, or an event of the stream
 * @returns {string} The summary
 */
export const summaryOf = entry => {
  const data = entry.data ?? {};
  const gate = gateFailureSummary(data);
  if (gate) {
    return gate;
  }
  const text =
    [data.text, data.msg, data.title, data.error, data.summary].find(
      value => typeof value === 'string' && value
    ) ?? (Object.keys(data).length > 0 ? JSON.stringify(data) : '');
  const line = String(text).replaceAll(/\s+/g, ' ').trim();

  return line.length > SUMMARY_MAX
    ? `${line.slice(0, SUMMARY_MAX - 1)}…`
    : line;
};

/**
 * Prints one entry as a line, or as one JSON object per line with `--json`.
 *
 * @param {CommandContext} ctx - The command context
 * @param {any} entry - A log entry, or an event of the stream
 * @returns {void}
 */
const printEntry = ({ opts, io, out }, entry) => {
  if (opts.json) {
    io.stdout.write(`${JSON.stringify(entry)}\n`);

    return;
  }

  const level = String(entry.level ?? 'info');
  const subject = entry.subject
    ? ` ${entry.subject.kind}:${entry.subject.id}`
    : '';
  const who = entry.actor ? ` by ${entry.actor.name}` : '';

  out.line(
    [
      new Date(entry.at).toISOString(),
      out.style(
        /** @type {any} */ (LEVEL_STYLES[level] ?? 'reset'),
        level.toUpperCase().padEnd(8)
      ),
      String(entry.category ?? '').padEnd(12),
      `${out.style('bold', entry.type)}${subject}${who}`,
      summaryOf(entry),
    ]
      .filter(Boolean)
      .join(' ')
  );
};

/**
 * Whether a streamed event passes the filters the page was read with; the
 * project and text filters read its data as the daemon does.
 *
 * @param {Record<string, any>} opts - The command's options
 * @param {any} event - An event of the stream
 * @returns {boolean} True to print it
 */
export const passes = (opts, event) => {
  const level =
    LOG_LEVELS[/** @type {keyof typeof LOG_LEVELS} */ (event.level)];
  const subject = event.subject
    ? `${event.subject.kind}:${event.subject.id}`
    : null;
  const checks = [
    !opts.category?.length || opts.category.includes(event.category),
    (level ?? LOG_LEVELS.info) >=
      LOG_LEVELS[/** @type {keyof typeof LOG_LEVELS} */ (opts.level ?? 'info')],
    !opts.node || event.nodeId === opts.node,
    !opts.subject || subject === opts.subject,
    !opts.project || event.data?.projectId === opts.project,
    !opts.search ||
      `${event.type} ${JSON.stringify(event.data ?? {})}`
        .toLowerCase()
        .includes(String(opts.search).toLowerCase()),
  ];

  return checks.every(Boolean);
};

/**
 * Reads one page of the log, newest first.
 *
 * @param {CommandContext} ctx - The command context
 * @param {Client} client - The daemon
 * @returns {Promise<{ entries: any[], next: string | null }>} The page
 */
const readPage = (ctx, client) =>
  client.get('/logs', {
    limit: ctx.opts.limit,
    before: ctx.opts.before,
    categories: ctx.opts.category?.join(','),
    minLevel: ctx.opts.level ?? 'info',
    node: ctx.opts.node,
    subject: ctx.opts.subject,
    project: ctx.opts.project,
    q: ctx.opts.search,
    since: ctx.opts.since,
    until: ctx.opts.until,
  });

/**
 * The filters of `--follow` with the node and project by id, as the stream
 * names them.
 *
 * @param {CommandContext} ctx - The command context
 * @param {Client} client - The daemon
 * @returns {Promise<Record<string, any>>} The options, resolved
 */
const followFilters = async (ctx, client) => {
  const opts = { ...ctx.opts };

  if (opts.project) {
    const project = await client.get(`/projects/${enc(opts.project)}`);

    opts.project = project.id;
  }

  if (opts.node) {
    const body = await client.get('/nodes');
    const node = matchNode(body.nodes, opts.node);

    opts.node = node?.id ?? opts.node;
  }

  return opts;
};

/**
 * Prints the page oldest first, then new events as they come until Ctrl-C.
 *
 * @param {CommandContext} ctx - The command context
 * @param {Client} client - The daemon
 * @param {any[]} entries - The page, newest first
 * @returns {Promise<void>}
 */
const follow = async (ctx, client, entries) => {
  const filters = await followFilters(ctx, client);
  using interrupt = onInterrupt();
  const newest = entries.find(entry => entry.source === 'event');
  const stream = client.stream('/events', {
    query: { since: newest?.sourceId },
    signal: interrupt.signal,
  });

  for (const entry of entries.toReversed()) {
    printEntry(ctx, entry);
  }

  for await (const message of stream) {
    const event = JSON.parse(message.data);

    if (passes(filters, event)) {
      printEntry(ctx, entryOfStreamEvent(event));
    }
  }
};

/**
 * Throws when `--follow` comes with an end, which new entries are past.
 *
 * @param {Record<string, any>} opts - The command's options
 * @returns {void}
 * @throws {InvalidArgumentError} With `--until` or `--before`
 */
const assertFollowable = opts => {
  if (opts.follow && (opts.until || opts.before)) {
    throw new InvalidArgumentError(
      '--follow prints new entries, so it takes no --until or --before'
    );
  }
};

/**
 * Registers `vespiary logs`: the log of events and, for an admin, the audit
 * log, as the dashboard's Logs page shows it.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} program - The root command
 * @returns {void}
 */
export const registerLogCommands = (io, program) => {
  const logs = program
    .command('logs')
    .option(
      '--category <names>',
      `only these categories (comma-separated, repeatable): ${LOG_CATEGORIES.join(', ')}`,
      list
    )
    .option(
      '--level <level>',
      `this severity and above (default info): ${LOG_LEVEL_NAMES.join(', ')}`,
      choice(LOG_LEVEL_NAMES, '--level')
    )
    .option('--node <node>', 'only events this node wrote (id or name)')
    .option('--project <project>', 'only events about this project')
    .option('--subject <kind:id>', 'only events about this, e.g. job:j_123')
    .option('--search <text>', 'only entries whose type or data has this')
    .option('--since <when>', 'ms, ISO date or a duration like 24h, 7d')
    .option('--until <when>', 'ms, ISO date or a duration')
    .option(
      '--limit <n>',
      'how many (default 50, at most 200)',
      intArg({ min: 1, max: 200 })
    )
    .option('--before <cursor>', 'page: the next cursor of the page before')
    .option(
      '-f, --follow',
      'keep printing new events until Ctrl-C (audit entries are not followed)'
    )
    .description(
      'the log: events, alerts and, for an owner, the audit log, oldest first'
    );

  bind(io, clientOptions(logs), async ctx => {
    assertFollowable(ctx.opts);

    const client = await ctx.client();
    const page = await readPage(ctx, client);

    if (ctx.opts.follow) {
      await follow(ctx, client, page.entries);

      return;
    }

    if (ctx.opts.json) {
      ctx.out.result(page);

      return;
    }

    if (page.entries.length === 0) {
      ctx.out.line(ctx.out.style('dim', 'no log entries'));
    }

    for (const entry of page.entries.toReversed()) {
      printEntry(ctx, entry);
    }

    if (page.next) {
      ctx.out.line(
        ctx.out.style(
          'dim',
          `For older entries, keep the same filters and use --before ${page.next}`
        )
      );
    }
  });
};
