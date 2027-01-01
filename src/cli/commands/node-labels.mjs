import { enc, examples, list } from '../arguments.mjs';
import { bind, clientOptions } from '../context.mjs';

/** @import { Command } from 'commander' */
/** @import { Io } from '../types.d.ts' */

/**
 * Registers `nodes labels`: shows a node's labels, or replaces a satellite's.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} nodes - The `nodes` command
 * @returns {void}
 */
export const registerNodeLabels = (io, nodes) => {
  const command = nodes
    .command('labels')
    .argument('<id>', 'node id (see vespiary nodes ls)')
    .option(
      '--set <labels>',
      'replace every label of a satellite (comma-separated); none removes all',
      list
    )
    .description(
      "show the labels jobs can require of a node, or set a satellite's"
    );

  examples(command, [
    'vespiary nodes labels n_abc123',
    'vespiary nodes labels n_abc123 --set gpu,big',
  ]);

  bind(io, clientOptions(command), async (ctx, id) => {
    const client = await ctx.client();
    const { set } = ctx.opts;
    const path = `/nodes/${enc(id)}`;
    const request = set
      ? client.patch(`${path}/labels`, {
          labels: set.join() === 'none' ? [] : set,
        })
      : client.get(path);
    const node = await request;

    ctx.out.result(node, data =>
      ctx.out.success(
        `${data.name} has ${data.labels.join(', ') || 'no labels'}`
      )
    );
  });
};
