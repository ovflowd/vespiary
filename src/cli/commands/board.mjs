import { bind, clientOptions } from '../context.mjs';
import { formatTime } from '../format.mjs';
import { readValueArg } from '../input.mjs';

/** @import { Command } from 'commander' */
/** @import { Io } from '../types.d.ts' */

/**
 * Registers `vespiary board`: the orchestrator's published status board.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} program - The root command
 * @returns {void}
 */
export const registerBoardCommands = (io, program) => {
  const board = program
    .command('board')
    .description("the orchestrator's published status board");
  const show = board
    .command('show', { isDefault: true })
    .description('print the board');

  bind(io, clientOptions(show), async ctx => {
    const client = await ctx.client();
    const body = await client.get('/board');

    ctx.out.result(body, data => {
      ctx.out.line(
        ctx.out.style(
          'dim',
          `updated ${formatTime(data.updatedAt)} by ${data.updatedBy ?? '-'}`
        )
      );
      ctx.out.line(data.text || '(empty)');
    });
  });

  const set = board
    .command('set')
    .argument('<text>', '- reads stdin, @file reads a file')
    .description('replace the board');

  bind(io, clientOptions(set), async (ctx, textArg) => {
    const text = await readValueArg(ctx.io, textArg);
    const client = await ctx.client();
    const body = await client.put('/board', { text });

    ctx.out.result(body, () => ctx.out.success('board updated'));
  });
};
