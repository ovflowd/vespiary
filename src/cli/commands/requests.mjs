import { isVespiaryError } from '#core/errors.mjs';
import { shellQuote } from '#core/shell.mjs';
import { MAX_PRIORITY } from '#services/constants.mjs';

import { choice, enc, intArg } from '../arguments.mjs';
import { bind, clientOptions } from '../context.mjs';
import { formatTime } from '../format.mjs';
import { readValueArg } from '../input.mjs';

/** @import { Command } from 'commander' */
/** @import { Column, CommandContext, Io, Output } from '../types.d.ts' */

const REQUEST_ID = 'request id (r_...)';

/**
 * A request's title, or its text when it has none.
 *
 * @param {any} row - The request
 * @returns {string} The title
 */
const titleCell = row => row.title ?? row.text;

/** @type {Column[]} */
const REQUEST_COLUMNS = [
  { key: 'id' },
  { key: 'status' },
  { key: 'kind' },
  { key: 'waiting on', from: 'waitingOn' },
  { key: 'priority', label: 'prio', align: 'right' },
  { key: 'from', from: 'fromLabel' },
  { key: 'source' },
  { key: 'created', from: 'createdAt', format: 'time' },
  { key: 'title', get: titleCell, max: 70 },
];

/**
 * Prints a request and its replies.
 *
 * @param {Output} out - The output
 * @param {any} request - The request
 * @returns {void}
 */
const printRequest = (out, request) => {
  out.pairs([
    ['id', request.id],
    ['status', request.status],
    ['waiting on', request.waitingOn],
    ['from', `${request.fromLabel} via ${request.source}`],
    ['created', formatTime(request.createdAt)],
    ['title', request.title],
  ]);
  out.line();
  out.line(request.text);
  if (request.escalationReason) {
    out.line(`Escalation reason: ${request.escalationReason}`);
  }

  for (const reply of request.replies ?? []) {
    out.line();
    out.line(out.style('dim', `— ${reply.by}, ${formatTime(reply.at)}`));
    out.line(reply.text);
  }
};

/**
 * Posts a request to the orchestrator.
 *
 * @param {CommandContext} ctx - The command context
 * @param {string} textArg - The text, `-` or `@file`
 * @returns {Promise<void>}
 */
const addRequest = async (ctx, textArg) => {
  const text = await readValueArg(ctx.io, textArg);
  const client = await ctx.client();
  const request = await client.post('/requests', {
    text,
    kind: ctx.opts.kind,
    ...(ctx.opts.title ? { title: ctx.opts.title } : {}),
    ...(ctx.opts.priority === undefined ? {} : { priority: ctx.opts.priority }),
  });

  ctx.out.result(request, () => ctx.out.success(`posted ${request.id}`));
};

/**
 * Sends a reply and shows how to reopen a closed request.
 *
 * @param {CommandContext} ctx - The command context
 * @param {string} id - The request id
 * @param {string} textArg - The text, `-` or `@file`
 * @returns {Promise<void>}
 */
const replyToRequest = async (ctx, id, textArg) => {
  const text = await readValueArg(ctx.io, textArg);
  const client = await ctx.client();
  let body;
  try {
    body = await client.post(`/requests/${enc(id)}/reply`, {
      text,
      close: Boolean(ctx.opts.close),
    });
  } catch (error) {
    if (isVespiaryError(error) && error.code === 'E_CONFLICT') {
      error.message += `. Run vespiary requests reopen ${shellQuote(id)}`;
    }
    throw error;
  }

  ctx.out.result(body, () =>
    ctx.out.success(`replied to ${id}${ctx.opts.close ? ' and closed it' : ''}`)
  );
};

/**
 * Registers `requests ls` and `requests show`.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} requests - The `requests` command
 * @returns {void}
 */
const registerListing = (io, requests) => {
  const ls = requests
    .command('ls')
    .alias('list')
    .option(
      '--status <status>',
      'open (default), closed or all',
      choice(['open', 'closed', 'all'], 'status')
    )
    .option(
      '--offset <n>',
      'skip matching entries',
      intArg({ min: 0, max: 2147483647 })
    )
    .option('--before <id>', 'entries older than this id')
    .option('--limit <n>', 'how many', intArg({ min: 1, max: 1000 }))
    .description('list requests');

  bind(io, clientOptions(ls), async ctx => {
    const client = await ctx.client();
    const status = ctx.opts.status ?? 'open';
    const body = await client.get('/requests', {
      status: status === 'all' ? undefined : status,
      offset: ctx.opts.offset,
      before: ctx.opts.before,
      limit: ctx.opts.limit,
    });

    ctx.out.result(body, data => {
      ctx.out.table(data.requests, REQUEST_COLUMNS, { empty: 'no requests' });
      if (data.total !== undefined) {
        ctx.out.line(
          `Showing ${data.requests.length} of ${data.total} requests`
        );
      }
    });
  });

  const show = requests
    .command('show')
    .argument('<id>', REQUEST_ID)
    .description('show a request and its replies');

  bind(io, clientOptions(show), async (ctx, id) => {
    const client = await ctx.client();
    const request = await client.get(`/requests/${enc(id)}`);

    ctx.out.result(request, data => printRequest(ctx.out, data));
  });
};

/**
 * Registers `vespiary requests`: requests from humans and agents to the
 * orchestrator.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} program - The root command
 * @returns {void}
 */
export const registerRequestCommands = (io, program) => {
  const requests = program
    .command('requests')
    .description('requests from humans and agents to the orchestrator');

  registerListing(io, requests);

  const reply = requests
    .command('reply')
    .argument('<id>', REQUEST_ID)
    .argument('<text>', 'reply text; - reads stdin, @file reads a file')
    .option('--close', 'close the request with this reply')
    .description(
      'reply to an open request (delivered back to the chat it came from)'
    );

  bind(io, clientOptions(reply), replyToRequest);

  const close = requests
    .command('close')
    .argument('<id>', REQUEST_ID)
    .description('close a request');

  bind(io, clientOptions(close), async (ctx, id) => {
    const client = await ctx.client();
    const request = await client.post(`/requests/${enc(id)}/close`);

    ctx.out.result(request, () => ctx.out.success(`closed ${id}`));
  });

  const obsolete = requests
    .command('close-obsolete')
    .description('close requests from finished jobs');
  bind(io, clientOptions(obsolete), async ctx => {
    const client = await ctx.client();
    const result = await client.post('/requests/close-obsolete', {});
    ctx.out.result(result, () =>
      ctx.out.success(`closed ${result.closed} obsolete requests`)
    );
  });

  const reopen = requests
    .command('reopen')
    .argument('<id>', REQUEST_ID)
    .description('reopen a closed request');

  bind(io, clientOptions(reopen), async (ctx, id) => {
    const client = await ctx.client();
    const request = await client.post(`/requests/${enc(id)}/reopen`);

    ctx.out.result(request, () => ctx.out.success(`reopened ${id}`));
  });

  const add = requests
    .command('add')
    .argument('<text>', 'the request; - reads stdin, @file reads a file')
    .option('-t, --title <title>', 'short title')
    .option(
      '--kind <kind>',
      'question (default), blocker, info or approval',
      choice(['question', 'blocker', 'info', 'approval'], 'kind')
    )
    .option(
      '--priority <n>',
      'higher is more urgent',
      intArg({ min: -MAX_PRIORITY, max: MAX_PRIORITY })
    )
    .description('post a request to the orchestrator');

  bind(io, clientOptions(add), addRequest);
};
