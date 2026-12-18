import { intArg, list } from '../arguments.mjs';
import { DEFAULT_RECENT_EVENTS } from '../constants.mjs';
import { bind, clientOptions } from '../context.mjs';
import { onInterrupt } from '../interrupt.mjs';

/** @import { Command } from 'commander' */
/** @import { Client, CommandContext, Io } from '../types.d.ts' */

/**
 * Prints one event as a log line, or as one JSON object per line with
 * `--json`.
 *
 * @param {CommandContext} ctx - The command context
 * @param {any} event - The event
 * @returns {void}
 */
const printEvent = ({ opts, io, out }, event) => {
  if (opts.json) {
    io.stdout.write(`${JSON.stringify(event)}\n`);

    return;
  }

  const subject = event.subject
    ? ` ${event.subject.kind}:${event.subject.id}`
    : '';

  out.line(
    `${new Date(event.at).toISOString()} ${out.style('bold', event.type)}${subject} ${JSON.stringify(event.data ?? {})}`
  );
};

/**
 * Prints the newest events, oldest first.
 *
 * @param {CommandContext} ctx - The command context
 * @param {Client} client - The daemon
 * @returns {Promise<void>}
 */
const printRecent = async (ctx, client) => {
  const body = await client.get('/events/recent', {
    before: ctx.opts.before,
    limit: ctx.opts.limit ?? DEFAULT_RECENT_EVENTS,
    types: ctx.opts.type?.join(','),
  });

  for (const event of body.events.toReversed()) {
    printEvent(ctx, event);
  }
};

/**
 * Streams live events until Ctrl-C or `--limit`.
 *
 * @param {CommandContext} ctx - The command context
 * @param {Client} client - The daemon
 * @returns {Promise<void>}
 */
const streamEvents = async (ctx, client) => {
  using interrupt = onInterrupt();
  const stream = client.stream('/events', {
    query: { since: ctx.opts.since, types: ctx.opts.type?.join(',') },
    signal: interrupt.signal,
  });
  let seen = 0;

  for await (const event of stream) {
    printEvent(ctx, JSON.parse(event.data));
    seen += 1;

    if (ctx.opts.limit && seen >= ctx.opts.limit) {
      interrupt.abort();
      break;
    }
  }
};

/**
 * Registers `vespiary events`: live events, or the newest ones.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} program - The root command
 * @returns {void}
 */
export const registerEventCommands = (io, program) => {
  const events = program
    .command('events')
    .option(
      '--since <id>',
      'replay events after this id first (0 = everything kept)',
      intArg({ min: 0 })
    )
    .option(
      '--type <types>',
      'event types or prefixes like job. (comma-separated, repeatable)',
      list
    )
    .option(
      '--limit <n>',
      'stop after this many events (--recent: how many, default 20)',
      intArg({ min: 1 })
    )
    .option(
      '--before <id>',
      'with --recent, events before this id',
      intArg({ min: 1 })
    )
    .option('--recent', 'print the newest events and exit instead of streaming')
    .description(
      'stream live events (Ctrl-C to stop); --json prints one JSON object per line'
    );

  bind(io, clientOptions(events), async ctx => {
    const client = await ctx.client();

    if (ctx.opts.recent) {
      await printRecent(ctx, client);
    } else {
      await streamEvents(ctx, client);
    }
  });
};
