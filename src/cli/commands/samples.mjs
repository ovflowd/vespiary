import { enc, intArg } from '../arguments.mjs';
import { SAMPLE_COLUMNS } from '../columns.mjs';
import { bind, clientOptions } from '../context.mjs';

/** @import { Command } from 'commander' */
/** @import { Io } from '../types.d.ts' */

/**
 * Registers the resource history command.
 *
 * @param {Io} io - Process streams and environment
 * @param {Command} command - The samples command with its ID argument
 * @param {string} resource - The resource route
 * @param {string} description - The samples command description
 */
export const registerSamples = (io, command, resource, description) => {
  const samples = command
    .option(
      '--limit <n>',
      'most recent samples',
      intArg({ min: 1, max: 10_000 })
    )
    .description(description);

  bind(io, clientOptions(samples), async (ctx, id) => {
    const client = await ctx.client();
    const body = await client.get(`${resource}/${enc(id)}/samples`, {
      limit: ctx.opts.limit,
    });

    ctx.out.result(body, data =>
      ctx.out.table(data.samples, SAMPLE_COLUMNS, { empty: 'no samples yet' })
    );
  });
};
