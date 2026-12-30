import { enc, examples } from '../arguments.mjs';
import { bind, clientOptions } from '../context.mjs';
import { escapeLines } from '../format.mjs';

/** @import { Command } from 'commander' */
/** @import { Column, CommandContext, Io } from '../types.d.ts' */

/**
 * A file's lines added and removed, or `binary`.
 *
 * @param {any} row - The file
 * @returns {string} The cell
 */
const linesCell = row =>
  row.binary ? 'binary' : `+${row.additions} -${row.deletions}`;

/**
 * A file's path, with the path a rename moves it from.
 *
 * @param {any} row - The file
 * @returns {string} The cell
 */
const pathCell = row =>
  row.oldPath ? `${row.oldPath} -> ${row.path}` : row.path;

/** @type {Column[]} */
export const FILE_COLUMNS = [
  { key: 'status' },
  { key: 'path', get: pathCell, max: 100 },
  { key: 'lines', get: linesCell, align: 'right' },
];

/** @type {Column[]} */
const SKIPPED_COLUMNS = [
  { key: 'not written', from: 'path', max: 80 },
  { key: 'reason' },
];

/**
 * Prints the diff of one file.
 *
 * @param {CommandContext} ctx - The command context
 * @param {any} diff - The API's answer
 * @returns {void}
 */
export const printDiff = (ctx, diff) => {
  ctx.out.result(diff, data => {
    if (data.binary) {
      ctx.out.info(`${data.path}: binary file`);
    }
    if (data.binary && !data.patch) {
      return;
    }
    if (data.truncated && !data.patch) {
      ctx.out.info(`${data.path}: too large to show`);
    } else {
      ctx.io.stdout.write(escapeLines(data.patch));

      if (data.truncated) {
        ctx.out.warn('the diff was cut short');
      }
    }
  });
};

/**
 * Shows a write back's files, or the diff of one of them.
 *
 * @param {CommandContext} ctx - The command context
 * @param {string} id - The write's id
 * @param {string | undefined} path - One of its files
 * @returns {Promise<void>}
 */
const showWrite = async (ctx, id, path) => {
  const client = await ctx.client();

  if (path === undefined) {
    const body = await client.get(`/sources/writes/${enc(id)}/files`);

    ctx.out.result(body, data => {
      ctx.out.table(data.files, FILE_COLUMNS, { empty: 'no files' });

      if (data.skipped.length > 0) {
        ctx.out.table(data.skipped, SKIPPED_COLUMNS);
      }
    });

    return;
  }

  const diff = await client.get(
    `/sources/writes/${enc(id)}/diff?path=${enc(path)}`
  );

  printDiff(ctx, diff);
};

/**
 * Registers `projects write`.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} projects - The `projects` command
 * @returns {void}
 */
export const registerWriteCommand = (io, projects) => {
  const write = projects
    .command('write')
    .argument('<id>', 'a write back (projects writes)')
    .argument('[path]', 'one of its files: print its diff')
    .description("a write back's files, or the diff of one");

  examples(write, [
    'vespiary projects write sw_01JX…',
    'vespiary projects write sw_01JX… pricing/index.html',
  ]);
  bind(io, clientOptions(write), showWrite);
};
