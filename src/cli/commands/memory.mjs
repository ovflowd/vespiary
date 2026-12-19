import { invalid } from '#core/errors.mjs';

import { bind, clientOptions } from '../context.mjs';
import { readValueArg } from '../input.mjs';

/** @import {Command} from 'commander' */
/** @import {Io} from '../types.d.ts' */

/**
 * Accept JSON from stdin so memory bodies need never enter shell history.
 * @param {Io} io - Streams
 * @param {Command} program - Root command
 */
export const registerMemoryCommands = (io, program) => {
  const command = program
    .command('memory')
    .description('manage reference memories')
    .argument(
      '<action>',
      'list, search, create, update, pin, archive, approve, reject, delete, export or import'
    )
    .argument('[json]', 'JSON object, @file or - for stdin', '{}');
  bind(io, clientOptions(command), async (ctx, action, arg) => {
    const raw = await readValueArg(ctx.io, arg);
    let data;
    try {
      data = JSON.parse(raw);
    } catch {
      throw invalid('Expected memory JSON');
    }
    if (!data || typeof data !== 'object') {
      throw invalid('Expected memory object');
    }
    const client = await ctx.client();
    const response = await client.post('/memories', {
      ...data,
      action: action === 'search' ? 'list' : action,
    });
    ctx.out.result(response, value =>
      ctx.out.line(JSON.stringify(value, null, 2))
    );
  });
};
