import { enc } from '../arguments.mjs';
import { bind, clientOptions } from '../context.mjs';

/** @import { Command } from 'commander' */
/** @import { Column, Io } from '../types.d.ts' */

/** @type {Column[]} */
const QUEUE_COLUMNS = [
  { key: 'id' },
  { key: 'root' },
  { key: 'name' },
  { key: 'size', format: 'bytes', align: 'right' },
  { key: 'queuedAt', label: 'queued', format: 'time' },
  { key: 'expiresAt', label: 'expires', format: 'time' },
];

/** @type {Column[]} */
const HELD_COLUMNS = [
  { key: 'id' },
  { key: 'kind' },
  { key: 'root' },
  { key: 'path' },
  { key: 'size', format: 'bytes', align: 'right' },
  { key: 'at', label: 'asked', format: 'time' },
  { key: 'allowedUntil', label: 'allowed until', format: 'time' },
];

/**
 * Registers `files queue` and `unqueue`: the drops the primary keeps for a
 * satellite that is asleep.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} files - The `nodes files` command
 * @returns {void}
 */
const registerQueue = (io, files) => {
  const queue = files
    .command('queue')
    .argument('<node>', 'node id or name')
    .description(
      'drops waiting for a node that is asleep, sent when it is back'
    );

  bind(io, clientOptions(queue), async (ctx, node) => {
    const client = await ctx.client();
    const body = await client.get(`/nodes/${enc(node)}/files/queue`);

    ctx.out.result(body, data =>
      ctx.out.table(data.drops, QUEUE_COLUMNS, { empty: 'nothing queued' })
    );
  });

  const unqueue = files
    .command('unqueue')
    .argument('<node>', 'node id or name')
    .argument('<id>', 'queued drop')
    .description('cancel a drop waiting for a node');

  bind(io, clientOptions(unqueue), async (ctx, node, id) => {
    const client = await ctx.client();
    const body = await client.delete(
      `/nodes/${enc(node)}/files/queue/${enc(id)}`
    );

    ctx.out.result(body, data =>
      ctx.out.success(`cancelled ${data.drop.name} for ${node}`)
    );
  });
};

/**
 * Registers `files held`, `accept` and `reject`: what waits for the person
 * on this node. Run them on the node itself; its primary can't.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} files - The `nodes files` command
 * @returns {void}
 */
const registerHeld = (io, files) => {
  const held = files
    .command('held')
    .description(
      'drops and fetches waiting for you on this node (run it on the node)'
    );

  bind(io, clientOptions(held), async ctx => {
    const client = await ctx.client();
    const body = await client.get('/files/held');

    ctx.out.result(body, data =>
      ctx.out.table(data.holds, HELD_COLUMNS, { empty: 'nothing waits' })
    );
  });

  for (const [name, description, done] of /** @type {const} */ ([
    [
      'accept',
      'land a held drop in its inbox, or allow a held fetch for 25 hours',
      'accepted',
    ],
    ['reject', 'delete a held drop, or refuse a held fetch', 'rejected'],
  ])) {
    const command = files
      .command(name)
      .argument('<id>', 'hold, from `vespiary nodes files held`')
      .description(`${description} (run it on the node)`);

    bind(io, clientOptions(command), async (ctx, id) => {
      const client = await ctx.client();
      const body = await client.post(`/files/held/${enc(id)}/${name}`);

      ctx.out.result(body, data =>
        ctx.out.success(
          `${done} ${data.hold.kind} ${data.hold.name ?? data.hold.path}`
        )
      );
    });
  }
};

/**
 * Registers the commands for what waits: drops queued on the primary and
 * holds on this node.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} files - The `nodes files` command
 * @returns {void}
 */
export const registerWaitingCommands = (io, files) => {
  registerQueue(io, files);
  registerHeld(io, files);
};
