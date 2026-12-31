import { enc, examples } from '../arguments.mjs';
import { bind, clientOptions } from '../context.mjs';
import { FILE_COLUMNS, printDiff } from './project-writes.mjs';
import { JOB_ID } from './queue-changes.mjs';

/** @import { Command } from 'commander' */
/** @import { Column, CommandContext, Io } from '../types.d.ts' */

/**
 * The start of a commit's hash.
 *
 * @param {any} row - The commit
 * @returns {string} The cell
 */
const shortHash = row => row.sha.slice(0, 10);

/** @type {Column[]} */
const COMMIT_COLUMNS = [
  { key: 'commit', get: shortHash },
  { key: 'subject', max: 80 },
  { key: 'author', max: 30 },
  { key: 'at', format: 'time' },
];

/**
 * Shows a job's commits and files, or the diff of one of its files.
 *
 * @param {CommandContext} ctx - The command context
 * @param {string} id - The job
 * @param {string | undefined} path - One of its files
 * @returns {Promise<void>}
 */
const showChanges = async (ctx, id, path) => {
  const client = await ctx.client();

  if (path !== undefined) {
    const diff = await client.get(`/jobs/${enc(id)}/diff`, { path });

    printDiff(ctx, diff);

    return;
  }

  const body = await client.get(`/jobs/${enc(id)}/changes`);

  ctx.out.result(body, data => {
    if (data.note) {
      ctx.out.info(data.note);
      ctx.out.line();
    }

    ctx.out.table(data.commits, COMMIT_COLUMNS, { empty: 'no commits' });
    ctx.out.line();
    ctx.out.table(data.files, FILE_COLUMNS, { empty: 'no files' });

    if (data.commitsTruncated) {
      ctx.out.warn('only the 100 newest commits are listed');
    }

    if (data.filesTruncated) {
      ctx.out.warn('only the first 1,000 files are listed');
    }
  });
};

/**
 * Registers `jobs diff`.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} jobs - The `jobs` command
 * @returns {void}
 */
export const registerJobDiff = (io, jobs) => {
  const diff = jobs
    .command('diff')
    .argument('<id>', JOB_ID)
    .argument('[path]', 'one of its files: print its diff')
    .description('the commits and files a job changed, or the diff of one');

  examples(diff, [
    'vespiary jobs diff j_01JX…',
    'vespiary jobs diff j_01JX… src/index.mjs',
  ]);
  bind(io, clientOptions(diff), showChanges);
};
