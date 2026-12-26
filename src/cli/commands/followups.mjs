import { invalid } from '#core/errors.mjs';

import { enc } from '../arguments.mjs';
import { bind, clientOptions } from '../context.mjs';

/** @import { Client } from '../types.d.ts' */
/** @import {Command} from 'commander' */
/** @import { CommandContext, Io } from '../types.d.ts' */

/** @param {Io} io - Streams
 * @param {Command} program - Root command */
export function registerFollowupCommands(io, program) {
  const command = program
    .command('followups')
    .description('inspect or manage review follow-ups')
    .argument('<action>', 'ls, show, clean-up, job, dismiss, export or metrics')
    .argument('[id]', 'follow-up ID, or the project for clean-up')
    .option(
      '--for <who>',
      'list only what needs a person, agents or checks (failed checks no reviewed change caused)'
    )
    .option('--note <text>', 'your decision, for the agent of a job')
    .option('--reason <text>', 'dismissal reason')
    .option('--issue', 'create an issue on the project’s connected git host')
    .option(
      '--confirmed-missing',
      'allow another issue creation after verifying the previous issue is absent'
    )
    .option('--dismissed', 'include dismissed follow-ups')
    .option('--after <id>', 'list the page after this ID');
  bind(io, clientOptions(command), async (ctx, action, id) => {
    const client = await ctx.client();
    const path = `/followups/${enc(id ?? '')}`;
    const query = new URLSearchParams({
      dismissed: ctx.opts.dismissed ? '1' : '0',
    });
    if (ctx.opts.after) {
      query.set('after', ctx.opts.after);
    }
    if (ctx.opts.for) {
      query.set('for', ctx.opts.for);
    }
    if (!['ls', 'metrics'].includes(action) && !id) {
      throw invalid(
        action === 'clean-up' ? 'Expected a project' : 'Expected a follow-up ID'
      );
    }
    const result = await execute(client, action, path, {
      query,
      reason: ctx.opts.reason,
      note: ctx.opts.note,
      ids: id?.split(',') ?? [],
      issue: Boolean(ctx.opts.issue),
      confirmedMissing: Boolean(ctx.opts.confirmedMissing),
    });
    ctx.out.result(result, value =>
      ctx.out.line(value.markdown ?? JSON.stringify(value, null, 2))
    );
  });
}

/** @param {Awaited<ReturnType<CommandContext['client']>>} client - API
 * @param {string} action - Subcommand
 * @param {string} path - Encoded record route
 * @param {{query:URLSearchParams,reason?:string,note?:string,ids:string[],issue:boolean,confirmedMissing:boolean}} options - Listing and export options
 * @returns {ReturnType<Client['request']>} The daemon payload for the selected subcommand.
 */
function execute(
  client,
  action,
  path,
  { query, reason, note, ids, issue, confirmedMissing }
) {
  switch (action) {
    case 'metrics':
      return client.get('/review/metrics');
    case 'ls':
      return client.get(`/followups?${query}`);
    case 'show':
      return client.get(path);
    case 'job':
      return client.post('/followups/job', { ids, note });
    case 'clean-up':
      return client.post('/followups/clean-up', { project: ids.join(',') });
    case 'dismiss':
      return client.post(`${path}/dismiss`, { reason });
    case 'export':
      return client.post(`${path}/export`, {
        issue,
        ...(confirmedMissing && { confirmedMissing }),
      });
    default:
      throw invalid(
        'Expected ls, show, clean-up, job, dismiss, export or metrics'
      );
  }
}
