import { InvalidArgumentError } from 'commander';

import { enc, intArg } from '../arguments.mjs';
import { bind, clientOptions } from '../context.mjs';
/** @import {Command} from 'commander' */
/** @import {Io} from '../types.d.ts' */
/**
 * Registers `vespiary merge-queue`: jobs in every state.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} program - The root command
 * @returns {void}
 */
export const registerMerge = (io, program) => {
  const merge = program
    .command('merge-queue')
    .description(
      'manage reviewed work (approve or grant with a passkey on the dashboard)'
    );
  registerPolicy(io, merge);
  for (const action of MERGE_ACTIONS) {
    const cmd = merge.command(action).description(`${action} merge queue`);
    if (action !== 'ls') {
      cmd.argument('<id>', 'job or project ID');
    }
    cmd
      .option('--base <branch>', 'configured target branch')
      .option(
        '--priority <number>',
        'higher goes first',
        intArg({ min: -1000, max: 1000 })
      )
      .option('--depends <ids>', 'comma-separated job IDs');
    bind(io, clientOptions(cmd), async (ctx, id) => {
      const client = await ctx.client();
      let response;
      if (action === 'ls') {
        response = await client.get('/merge-queue');
      } else {
        response = await client.post('/merge-queue', {
          id,
          action,
          priority: ctx.opts.priority,
          depends: ctx.opts.depends?.split(','),
          base: ctx.opts.base,
        });
      }
      ctx.out.result(response, data =>
        ctx.out.line(JSON.stringify(data, null, 2))
      );
    });
  }
};
/** @param {Io} io - Streams
 * @param {Command} merge - Queue command */
function registerPolicy(io, merge) {
  const settings = merge
    .command('settings')
    .description('read or patch merge queue defaults or project overrides')
    .option('--project <id>', 'Git project')
    .argument('[json]', 'settings patch as JSON');
  bind(io, clientOptions(settings), async (ctx, raw) => {
    const client = await ctx.client();
    const patch = raw === undefined ? undefined : JSON.parse(raw);
    if (
      raw !== undefined &&
      (!patch || typeof patch !== 'object' || Array.isArray(patch))
    ) {
      throw new InvalidArgumentError('Expected a JSON object');
    }
    let value;
    if (ctx.opts.project) {
      const url = `/projects/${enc(ctx.opts.project)}`;
      const project = await client.get(url);
      const overrides = project.providerOverrides;
      value = overrides.mergeQueue ?? {};
      if (patch) {
        value = { ...value, ...patch };
        await client.patch(url, {
          providerOverrides: { ...overrides, mergeQueue: value },
        });
      }
    } else {
      let entry;
      if (patch) {
        entry = await client.patch('/settings/mergeQueue', patch);
      } else {
        entry = await client.get('/settings/mergeQueue');
      }
      value = entry.value;
    }
    ctx.out.result(value, data => ctx.out.line(JSON.stringify(data, null, 2)));
  });
}

const MERGE_ACTIONS = [
  'ls',
  'add',
  'up',
  'down',
  'priority',
  'remove',
  'retry',
  'pause',
  'resume',
  'revoke',
  'automatic',
  'manual',
  'fix',
];
