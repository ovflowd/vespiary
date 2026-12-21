import { enc } from './arguments.mjs';
import { JOB_ID } from './commands/queue-changes.mjs';
import { bind, clientOptions } from './context.mjs';
/** @import {Command} from 'commander' */
/** @import {Io} from './types.d.ts' */
/** @param {Io} io - Process IO
 * @param {Command} jobs - Jobs commands */
export function registerTree(io, jobs) {
  const stack = jobs
    .command('stack')
    .argument('<id>', JOB_ID)
    .option('--detach', 'start a new stack here')
    .description('reattach a job to its original stack');
  bind(io, clientOptions(stack), async (ctx, id) => {
    const client = await ctx.client();
    const result = await client.post(`/jobs/${enc(id)}/stack`, {
      detached: Boolean(ctx.opts.detach),
    });
    ctx.out.result(result, () => ctx.out.success('Stack updated'));
  });
  const tree = jobs
    .command('tree')
    .argument('<id>', JOB_ID)
    .description('show related jobs');
  bind(io, clientOptions(tree), async (ctx, id) => {
    const client = await ctx.client();
    const job = await client.get(`/jobs/${enc(id)}`);
    const members = new Map();
    for (const entry of [...job.stack, ...job.relatedJobs]) {
      if (!members.has(entry.id)) {
        members.set(entry.id, entry);
      }
    }
    const rows = [...members.values()];
    ctx.out.result(rows, () => {
      for (const row of rows) {
        ctx.out.info(
          `${row.id} [${row.state}] ${row.title} ${row.type ?? ''} ${row.relatedId ?? ''}`
        );
      }
    });
  });
}
