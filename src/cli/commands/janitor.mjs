import { bind, clientOptions } from '../context.mjs';
import { formatBytes, formatPercent, formatTime } from '../format.mjs';

/** @import { Command } from 'commander' */
/** @import { Column, Io, Output } from '../types.d.ts' */

/** @type {Column[]} */
const ACTION_COLUMNS = [
  { key: 'what' },
  { key: 'path', max: 70 },
  { key: 'bytes', format: 'bytes', align: 'right' },
  { key: 'done', format: 'flag' },
  { key: 'note', max: 60 },
];

/**
 * Prints a janitor pass: when, how full the disk was, and what it did.
 *
 * @param {Output} out - The output
 * @param {any} report - The pass, or null before the first one
 * @returns {void}
 */
const printJanitorReport = (out, report) => {
  if (!report) {
    out.info('no janitor pass has run on this node yet');

    return;
  }

  out.pairs([
    ['at', formatTime(report.at)],
    ['mode', report.apply ? 'applied' : 'dry run'],
    [
      'disk',
      `${report.level}, ${formatPercent(report.disk.usedPct)} used, ${formatBytes(report.disk.freeBytes)} free`,
    ],
    ['reclaimable', formatBytes(report.reclaimableBytes)],
  ]);
  out.line();
  out.table(report.actions, ACTION_COLUMNS, { empty: 'nothing to clean' });
};

/**
 * Registers `vespiary janitor`: disk cleanup report and runs (dry run unless
 * `--apply`).
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} program - The root command
 * @returns {void}
 */
export const registerJanitorCommands = (io, program) => {
  const janitor = program
    .command('janitor')
    .description('disk cleanup of worktrees, job logs and old rows');
  const report = janitor
    .command('report')
    .description('the last pass on this node');

  bind(io, clientOptions(report), async ctx => {
    const client = await ctx.client();
    const body = await client.get('/janitor/report');

    ctx.out.result(body, data => printJanitorReport(ctx.out, data.report));
  });

  const run = janitor
    .command('run')
    .option('--apply', 'delete and compress for real (default: dry run)')
    .option('--full', 'a full pass even when the disk is not under pressure')
    .description('run a pass now');

  bind(io, clientOptions(run), async ctx => {
    const client = await ctx.client();
    const body = await client.post('/janitor/run', {
      apply: Boolean(ctx.opts.apply),
      full: Boolean(ctx.opts.full),
    });

    ctx.out.result(body, data => printJanitorReport(ctx.out, data.report));
  });
};
