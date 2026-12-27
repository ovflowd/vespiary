import { invalid } from '#core/errors.mjs';

import { enc, list } from '../arguments.mjs';
import { KEPT_SECRET } from '../constants.mjs';
import { bind, clientOptions } from '../context.mjs';
import { readSecret, readValueArg } from '../input.mjs';
import { parseBoolean } from '../values.mjs';

/** @import { Command } from 'commander' */
/** @import { CommandContext, Io } from '../types.d.ts' */

export const CHANNEL_ID = 'channel id (see vespiary messaging ls)';

const BOOLEAN_FIELDS = new Set(['progress', 'commands', 'dm', 'enabled']);

const TOGGLES = /** @type {const} */ ([
  ['enable', true],
  ['disable', false],
]);

/**
 * The name after a `option.` or `secret.` prefix.
 *
 * @param {string} key - The field key
 * @param {string} prefix - The prefix, with its dot
 * @returns {string | null} The name, or null when the key has another form
 */
const prefixed = (key, prefix) =>
  key.startsWith(prefix) && key.length > prefix.length
    ? key.slice(prefix.length)
    : null;

/**
 * The channel patch `messaging set <id> <key> <value>` sends.
 *
 * @param {CommandContext} ctx - The command context
 * @param {string} key - The field
 * @param {string} raw - The value argument
 * @returns {Promise<Record<string, unknown>>} The channel patch
 */
const channelPatch = async (ctx, key, raw) => {
  if (key === 'label') {
    return { label: raw };
  }

  if (key === 'groupMessages') {
    return { groupMessages: raw === 'none' ? [] : list(raw, undefined) };
  }

  if (BOOLEAN_FIELDS.has(key)) {
    return { [key]: parseBoolean(raw) };
  }

  const option = prefixed(key, 'option.');

  if (option) {
    const value = await readValueArg(ctx.io, raw);

    return { options: { [option]: value } };
  }

  const secret = prefixed(key, 'secret.');

  if (!secret) {
    throw invalid(
      'key must be label, groupMessages, progress, commands, dm, enabled, option.<name> or secret.<name>'
    );
  }

  let value = null;

  if (raw !== 'null') {
    value = await readSecret({
      io: ctx.io,
      out: ctx.out,
      flag: key,
      value: raw,
    });
  }

  return { secrets: { [secret]: value } };
};

/**
 * Registers `messaging rm`, `enable` and `disable`.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} messaging - The `messaging` command
 * @returns {void}
 */
const registerLifecycle = (io, messaging) => {
  const rm = messaging
    .command('rm')
    .alias('remove')
    .argument('<id>', CHANNEL_ID)
    .description(
      `remove a channel, its session and its secrets ${KEPT_SECRET}`
    );

  bind(io, clientOptions(rm, { yes: true }), async (ctx, id) => {
    await ctx.confirm(`Remove channel ${id}?`);

    const client = await ctx.client();

    await client.delete(`/messaging/channels/${enc(id)}`);
    ctx.out.result({ id, deleted: true }, () =>
      ctx.out.success(`removed ${id}`)
    );
  });

  for (const [name, enabled] of TOGGLES) {
    const command = messaging
      .command(name)
      .argument('<id>', CHANNEL_ID)
      .description(`${name} a channel`);

    bind(io, clientOptions(command), async (ctx, id) => {
      const client = await ctx.client();
      const channel = await client.patch(`/messaging/channels/${enc(id)}`, {
        enabled,
      });

      ctx.out.result(channel, () => ctx.out.success(`${id} ${name}d`));
    });
  }
};

/**
 * Registers `messaging set` and `use-group`.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} messaging - The `messaging` command
 * @returns {void}
 */
const registerFields = (io, messaging) => {
  const set = messaging
    .command('set')
    .argument('<id>', CHANNEL_ID)
    .argument(
      '<key>',
      'label|groupMessages|progress|commands|dm|option.<name>|secret.<name>'
    )
    .argument(
      '<value>',
      'booleans on/off; option values -/@file; secrets as -, @file or env:NAME (null removes)'
    )
    .description(
      'change one channel field. For groupMessages use approvals,progress,alerts,brief or none. Everyone in the group will see the selected messages.'
    );

  bind(io, clientOptions(set), async (ctx, id, key, raw) => {
    const patch = await channelPatch(ctx, key, raw);
    const client = await ctx.client();
    const channel = await client.patch(`/messaging/channels/${enc(id)}`, patch);

    ctx.out.result(channel, () => ctx.out.success(`${id} ${key} updated`));
  });

  const useGroup = messaging
    .command('use-group')
    .argument('<id>', CHANNEL_ID)
    .argument(
      '<group>',
      'group/channel id from `messaging groups` (none to clear)'
    )
    .description('set the group used for commands and mentions');

  bind(io, clientOptions(useGroup), async (ctx, id, group) => {
    const client = await ctx.client();
    const channel = await client.post(`/messaging/channels/${enc(id)}/group`, {
      group: group === 'none' ? null : group,
    });

    ctx.out.result(channel, () =>
      ctx.out.success(`${id} now uses group ${channel.group ?? '(none)'}`)
    );
  });
};

/**
 * Registers `messaging status` and `test`.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} messaging - The `messaging` command
 * @returns {void}
 */
const registerChecks = (io, messaging) => {
  const status = messaging
    .command('status')
    .argument('<id>', CHANNEL_ID)
    .description('connection status of a channel');

  bind(io, clientOptions(status), async (ctx, id) => {
    const client = await ctx.client();
    const body = await client.get(`/messaging/channels/${enc(id)}/status`);

    ctx.out.result(body);
  });

  const test = messaging
    .command('test')
    .argument('<id>', CHANNEL_ID)
    .option('--text <text>', 'message to send')
    .description('send a test message to the group');

  bind(io, clientOptions(test), async (ctx, id) => {
    const client = await ctx.client();
    const result = await client.post(
      `/messaging/channels/${enc(id)}/test`,
      ctx.opts.text ? { text: ctx.opts.text } : {}
    );

    ctx.out.result(result, () =>
      ctx.out.success(`test message sent through ${id}`)
    );
  });
};

/**
 * Registers the commands that change or check one channel.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} messaging - The `messaging` command
 * @returns {void}
 */
export const registerChannelCommands = (io, messaging) => {
  registerLifecycle(io, messaging);
  registerFields(io, messaging);
  registerChecks(io, messaging);
};
