import { invalid } from '#core/errors.mjs';

import { bind, clientOptions } from '../context.mjs';

/** @import {Command} from 'commander' */
/** @import {Io} from '../types.d.ts' */

/** @param {Io} io - Streams
 * @param {Command} program - Root command */
export function registerFollowupCommands(io, program) {
  const command = program
    .command('followups')
    .description('inspect or manage review follow-ups')
    .argument('<action>', 'ls, show, dismiss, export or metrics')
    .argument('[id]', 'follow-up ID')
    .option('--issue', 'create an issue on the project’s connected git host')
    .option('--dismissed', 'include dismissed follow-ups')
    .option('--after <id>', 'list the page after this ID');
  bind(io, clientOptions(command), async (ctx, action, id) => {
    const client = await ctx.client();
    const path = `/followups/${encodeURIComponent(id ?? '')}`;
    const query = new URLSearchParams({
      dismissed: ctx.opts.dismissed ? '1' : '0',
    });
    if (ctx.opts.after) {
      query.set('after', ctx.opts.after);
    }
    if (!['ls', 'metrics'].includes(action) && !id) {
      throw invalid('Expected a follow-up ID');
    }
    const result = await execute(client, action, path, {
      query,
      issue: Boolean(ctx.opts.issue),
    });
    ctx.out.result(result, value =>
      ctx.out.line(value.markdown ?? JSON.stringify(value, null, 2))
    );
  });
}

/** @param {Awaited<ReturnType<import('../types.d.ts').CommandContext['client']>>} client - API
 * @param {string} action - Subcommand
 * @param {string} path - Encoded record route
 * @param {{query:URLSearchParams,issue:boolean}} options - Listing and export options */
function execute(client, action, path, { query, issue }) {
  switch (action) {
    case 'metrics':
      return client.get('/review/metrics');
    case 'ls':
      return client.get(`/followups?${query}`);
    case 'show':
      return client.get(path);
    case 'dismiss':
      return client.post(`${path}/dismiss`, {});
    case 'export':
      return client.post(`${path}/export`, { issue });
    default:
      throw invalid('Expected ls, show, dismiss, export or metrics');
  }
}
