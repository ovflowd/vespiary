/**
 * Starting a task from a terminal. Whoever starts it vouches for its text, so
 * the text is shown first, or a script names the revision it read.
 */

import { conflict, invalid } from '#core/errors.mjs';

import { enc, intArg } from '../arguments.mjs';
import { bind, clientOptions } from '../context.mjs';
import { tell } from '../output.mjs';
import { printTasks } from './planned-tasks.mjs';

/** @import { Command } from 'commander' */
/** @import { Client, CommandContext, Io } from '../types.d.ts' */

/**
 * @param {string} id - A task
 * @returns {string} Where its Start is read and sent
 */
const startPath = id => `/tasks/planned/${enc(id)}/start`;

/**
 * The text is indented, so that no line of it reads as one of the command's.
 *
 * @param {CommandContext} ctx - The command context
 * @param {string} text - Text somebody wrote
 * @returns {void}
 */
export const quote = (ctx, text) => {
  const lines = text.replaceAll('\r\n', '\n').replaceAll('\t', '    ');

  for (const line of lines.split('\n')) {
    tell(ctx, `  ${line}`);
  }
};

/**
 * @param {CommandContext} ctx - The command context
 * @param {any} preview - What Start would queue
 * @returns {void}
 */
const showWords = (ctx, { title, body, issue, written, linked }) => {
  tell(ctx, `Title: ${title}`);
  tell(ctx, 'Text:');
  quote(ctx, body || 'This task has no text.');

  if (linked) {
    tell(
      ctx,
      `Linked issue #${linked.key} (${linked.url}). Where you are an owner, the job may comment on it and close it, as the project is set up.`
    );
  }

  if (!issue) {
    return;
  }

  tell(
    ctx,
    `This task came from issue #${issue.key} (${issue.url}). Its title and text are written on the Git host by anybody: untrusted, and given to the agent marked as data. It is read again when the job runs.`
  );

  if (!written) {
    tell(ctx, 'The issue could not be read, so it is not shown.');

    return;
  }

  if (written.outside) {
    tell(
      ctx,
      "Somebody who is not on Vespiary may have written or changed it. The work will wait for a person's approval before it lands."
    );
  }

  tell(ctx, `Issue title: ${written.title}`);
  tell(ctx, 'Issue text:');
  quote(ctx, written.body || 'This issue has no text.');
};

/**
 * @param {Client} client - The daemon
 * @param {string} path - The task's Start
 * @returns {Promise<any>} What it would queue
 */
const read = async (client, path) => {
  const { preview } = await client.get(path);

  return preview;
};

/**
 * @param {CommandContext} ctx - The command context
 * @param {Client} client - The daemon
 * @param {string} id - The task
 * @returns {Promise<number>} The revision the person agreed to, or the one a
 * script names
 */
const agreed = async (ctx, client, id) => {
  if (ctx.opts.revision !== undefined) {
    return ctx.opts.revision;
  }

  const preview = await read(client, startPath(id));

  showWords(ctx, preview);
  await ctx.confirm('Start this task? You vouch for its text.');

  return preview.revision;
};

/**
 * @param {CommandContext} ctx - The command context
 * @param {Client} client - The daemon
 * @param {{ id: string, revision: number }} seen - The task and what was read
 * of it
 * @returns {Promise<any>} The started task
 * @throws `E_CONFLICT`, after showing the new text when it was rewritten
 */
const send = async (ctx, client, { id, revision }) => {
  const path = startPath(id);

  try {
    const body = await client.post(path, { revision });

    return body;
  } catch (error) {
    if (/** @type {any} */ (error).code !== 'E_CONFLICT') {
      throw error;
    }

    const now = await read(client, path);

    if (now.revision === revision || !now.startable) {
      throw error;
    }

    showWords(ctx, now);

    throw conflict(
      `This task changed since it was read, so it was not started. Above is what it says now. To start that, run \`vespiary tasks start ${id} --revision ${now.revision}\``
    );
  }
};

/**
 * @param {CommandContext} ctx - The command context
 * @param {string} id - The task
 * @returns {Promise<void>}
 */
const startTask = async (ctx, id) => {
  const { revision: named, json } = ctx.opts;

  if (named === undefined && (!ctx.interactive || json)) {
    throw invalid(
      `Starting shows the task's title and text and asks you, which takes a terminal and no --json. Read them with \`vespiary tasks show ${id} --json\`, then run \`vespiary tasks start ${id} --revision <revision>\``
    );
  }

  const client = await ctx.client();
  const revision = await agreed(ctx, client, id);
  const body = await send(ctx, client, { id, revision });

  await printTasks(ctx, body, [body.task]);
};

/**
 * Adds the command that queues a task's job.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} tasks - The `tasks` command
 * @returns {void}
 */
export const registerTaskStartCommand = (io, tasks) => {
  const start = tasks
    .command('start')
    .argument('<id>', 'the task')
    .option(
      '--revision <n>',
      'start what you read at this revision, without asking',
      intArg({ min: 1 })
    )
    .description('read a task and queue its job');
  bind(io, clientOptions(start), startTask);
};
