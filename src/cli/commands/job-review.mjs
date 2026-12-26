import { InvalidArgumentError } from 'commander';

import { enc } from '../arguments.mjs';
import { bind, clientOptions } from '../context.mjs';
import { JOB_ID } from './queue-changes.mjs';

/** @import {Command} from 'commander' */
/** @import {CommandContext,Io} from '../types.d.ts' */

/** @param {CommandContext} ctx - Command options and output
 * @param {string[]} named - Original job IDs */
async function dismissLoops(ctx, named) {
  const hasIds = named.length > 0;
  if (Boolean(ctx.opts.all) === hasIds) {
    throw new InvalidArgumentError('name the jobs to dismiss, or pass --all');
  }
  const client = await ctx.client();
  let ids = [...new Set(named)];
  if (ctx.opts.all) {
    const { items } = await client.get('/review/metrics');
    ids = items
      .filter((/** @type {{dismissible:boolean}} */ item) => item.dismissible)
      .map((/** @type {{id:string}} */ item) => item.id);
  }
  if (!ids.length) {
    ctx.out.result({ dismissed: [], skipped: [] }, () =>
      ctx.out.info('No waiting review loops to dismiss')
    );
    return;
  }
  await ctx.confirm(
    `Permanently dismiss ${ids.length} waiting review loop(s)?`
  );
  const result = await client.post('/review/loops/dismiss', { ids });
  ctx.out.result(result, data => {
    ctx.out.success(`Dismissed ${data.dismissed.length} review loop(s)`);
    if (data.skipped.length) {
      ctx.out.info(
        `Skipped ${data.skipped.length} missing or changed review loop(s)`
      );
    }
  });
}

/** Register the controls for automatic review rounds.
 * @param {Io} io - Process streams and environment
 * @param {Command} jobs - Parent command */
export function registerReviewControls(io, jobs) {
  for (const action of ['pause', 'resume', 'cancel']) {
    const command = jobs
      .command(`${action}-autopilot`)
      .argument('<id>', JOB_ID)
      .description(`${action} the review loop for this work`);
    bind(io, clientOptions(command), async (ctx, id) => {
      const client = await ctx.client();
      const result = await client.post(`/jobs/${enc(id)}/review-loop`, {
        action,
      });
      ctx.out.result(result);
    });
  }
  const dismiss = jobs
    .command('dismiss-autopilot')
    .argument('[ids...]', JOB_ID)
    .option('--all', 'dismiss all waiting review loops')
    .description('dismiss waiting review loops');
  bind(io, clientOptions(dismiss, { yes: true }), dismissLoops);
  const stop = jobs
    .command('stop-autopilot')
    .argument('<id>', JOB_ID)
    .description('stop future automatic review rounds for this work');
  bind(io, clientOptions(stop), async (ctx, id) => {
    const client = await ctx.client();
    const result = await client.post(`/jobs/${enc(id)}/stop-autopilot`, {});
    ctx.out.result(result, () => ctx.out.success('Review autopilot stopped'));
  });
}
