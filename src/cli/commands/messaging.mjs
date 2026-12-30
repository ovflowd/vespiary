import { PLATFORMS } from '#config/constants.mjs';
import { invalid } from '#core/errors.mjs';
import { NOTIFY_KINDS } from '#messaging/model.mjs';

import { choice, enc, examples, keyValue, list } from '../arguments.mjs';
import { PLATFORM_SECRETS } from '../constants.mjs';
import { bind, clientOptions } from '../context.mjs';
import { readSecret, readValueArg } from '../input.mjs';
import { askTerms } from '../terms.mjs';
import { CHANNEL_ID, registerChannelCommands } from './messaging-channels.mjs';
import { registerPairingCommands } from './messaging-pairing.mjs';
import { registerMessagingSettings } from './messaging-settings.mjs';

/** @import { Command } from 'commander' */
/** @import { Column, CommandContext, Io, Output } from '../types.d.ts' */

/** @type {Column[]} */
const CHANNEL_COLUMNS = [
  { key: 'id' },
  { key: 'platform' },
  { key: 'status' },
  { key: 'account', max: 30 },
  { key: 'group', max: 30 },
  {
    key: 'groupMessages',
    label: 'group messages',
    /** @param {any} row - Channel
     * @returns {string} Kinds sent to the group
     */
    get: row => row.groupMessages?.join(',') || 'none',
  },
  { key: 'progress', format: 'yesNo' },
  { key: 'commands', format: 'yesNo' },
  { key: 'dm', format: 'yesNo' },
  { key: 'detail', max: 70, format: 'said' },
];

/**
 * The secret names a platform needs.
 *
 * @param {any} row - The platform
 * @returns {string} The names, comma-separated
 */
const secretsCell = row =>
  row.secrets.map((/** @type {any} */ item) => item.key ?? item).join(', ');

/**
 * How a platform pairs, if it does.
 *
 * @param {any} row - The platform
 * @returns {string} The pairing methods, or empty
 */
const pairingCell = row => (row.pairing ? 'QR / phone code' : '');

/** @type {Column[]} */
const PLATFORM_COLUMNS = [
  { key: 'platform' },
  { key: 'secrets', get: secretsCell },
  { key: 'pairing', get: pairingCell },
  { key: 'groupHint', label: 'group id' },
];

/**
 * Reads the secrets a platform needs from its flags (or a prompt).
 *
 * @param {CommandContext} ctx - The command context
 * @param {keyof typeof PLATFORM_SECRETS} platform - The platform
 * @returns {Promise<Record<string, string>>} Secret name → value
 */
const channelSecrets = async (ctx, platform) => {
  /** @type {Record<string, string>} */
  const secrets = {};

  for (const { key, flag, label } of PLATFORM_SECRETS[platform]) {
    const option = key === 'botToken' ? ctx.opts.botToken : ctx.opts.appToken;

    if (option === undefined && !ctx.interactive) {
      throw invalid(`${platform} needs ${flag} (-, @file or env:NAME)`);
    }

    secrets[key] = await readSecret({
      io: ctx.io,
      out: ctx.out,
      flag,
      value: option ?? true,
      label,
    });
  }

  return secrets;
};

/**
 * Prints the added channel and what to do next, which the daemon would not
 * refuse: a disabled channel is enabled before it pairs or lists groups.
 *
 * @param {Output} out - The output
 * @param {string} platform - The platform
 * @param {any} channel - The added channel
 * @returns {void}
 */
const printAdded = (out, platform, channel) => {
  out.success(`added ${platform} channel ${channel.id}`);

  if (!channel.enabled) {
    out.info(`next: vespiary messaging enable ${channel.id}`);
  } else if (platform === 'whatsapp') {
    out.info(`next: vespiary messaging pair ${channel.id}`);
  } else if (!channel.group) {
    out.info(
      `next: vespiary messaging groups ${channel.id}, then vespiary messaging use-group ${channel.id} <group>`
    );
  }
};

/**
 * Adds a chat channel.
 *
 * @param {CommandContext} ctx - The command context
 * @param {keyof typeof PLATFORM_SECRETS} platform - The platform
 * @returns {Promise<void>}
 */
const addChannel = async (ctx, platform) => {
  const { opts } = ctx;
  const secrets = await channelSecrets(ctx, platform);
  const client = await ctx.client();
  const receipt = await askTerms(ctx, platform);
  const channel = await client.post('/messaging/channels', {
    ...receipt,
    ...(opts.id ? { id: opts.id } : {}),
    platform,
    enabled: !opts.disabled,
    label: opts.label ?? '',
    group: opts.group ?? null,
    progress: opts.progress,
    commands: opts.commands,
    dm: opts.dm,
    secrets,
    options: Object.fromEntries(opts.option ?? []),
  });

  ctx.out.result(channel, data => printAdded(ctx.out, platform, data));
};

/**
 * Registers `messaging ls`, `show` and `add`.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} messaging - The `messaging` command
 * @returns {void}
 */
const registerListAndAdd = (io, messaging) => {
  const ls = messaging
    .command('ls')
    .alias('list')
    .description('channels and their connection status');

  bind(io, clientOptions(ls), async ctx => {
    const client = await ctx.client();
    const body = await client.get('/messaging/channels');

    ctx.out.result(body, data =>
      ctx.out.table(data.channels, CHANNEL_COLUMNS, {
        empty: 'no channels: add one with `vespiary messaging add <platform>`',
      })
    );
  });

  const show = messaging
    .command('show')
    .argument('<id>', CHANNEL_ID)
    .description('one channel (secrets as refs)');

  bind(io, clientOptions(show), async (ctx, id) => {
    const client = await ctx.client();
    const channel = await client.get(`/messaging/channels/${enc(id)}`);

    ctx.out.result(channel);
  });

  const add = messaging
    .command('add')
    .argument('<platform>', PLATFORMS.join('|'), choice(PLATFORMS, 'platform'))
    .option('--id <id>', 'channel id (default: the platform name)')
    .option('--label <label>', 'display label')
    .option(
      '--group <id>',
      'group/channel id for commands and mentions (see `messaging groups`)'
    )
    .option(
      '--bot-token [value]',
      'Telegram/Discord/Slack bot token: - (stdin or prompt), @file or env:NAME'
    )
    .option(
      '--app-token [value]',
      'Slack app-level token (Socket Mode): -, @file or env:NAME'
    )
    .option('--no-progress', 'do not send job progress through this channel')
    .option('--no-commands', 'ignore /commands')
    .option('--no-dm', 'ignore direct messages and send none')
    .option(
      '--option <key=value>',
      'platform-specific option (repeatable)',
      keyValue
    )
    .option('--disabled', 'add it disabled')
    .description('add a chat channel');

  examples(add, [
    'vespiary messaging add telegram --bot-token env:TELEGRAM_BOT_TOKEN --group -1001234567890',
    'vespiary messaging add whatsapp && vespiary messaging pair whatsapp',
    'vespiary messaging add slack --bot-token @/run/keys/slack-bot --app-token -',
  ]);
  add.option('--accept-terms', 'accept service terms and usage policies');
  bind(io, clientOptions(add), addChannel);
};

/**
 * Registers `messaging notify` and `platforms`.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} messaging - The `messaging` command
 * @returns {void}
 */
const registerNotify = (io, messaging) => {
  const notify = messaging
    .command('notify')
    .argument('<text>', 'message text: - reads stdin, @file a file')
    .option(
      '--kind <kind>',
      NOTIFY_KINDS.join('|'),
      choice(NOTIFY_KINDS, 'kind'),
      'info'
    )
    .option(
      '--to <names>',
      'people or role:owner etc. who get it (comma-separated; default: the owners)',
      list
    )
    .option('--dm', 'require --to; every message goes out privately')
    .option('--channel <id>', 'only this channel')
    .option('--title <text>', 'a short heading')
    .description('send a message to the humans, as the orchestrator does');

  bind(io, clientOptions(notify), async (ctx, text) => {
    const body = await readValueArg(ctx.io, text);
    const client = await ctx.client();
    const queued = await client.post('/messaging/notify', {
      kind: ctx.opts.kind,
      text: body,
      to: ctx.opts.to ?? [],
      dm: Boolean(ctx.opts.dm),
      channel: ctx.opts.channel ?? null,
      title: ctx.opts.title ?? null,
    });

    ctx.out.result(queued, () =>
      ctx.out.success(queued.note ?? 'queued for delivery')
    );
  });

  const platforms = messaging
    .command('platforms')
    .description('supported platforms and the secrets each needs');

  bind(io, clientOptions(platforms), async ctx => {
    const client = await ctx.client();
    const body = await client.get('/messaging/platforms');

    ctx.out.result(body, data =>
      ctx.out.table(data.platforms, PLATFORM_COLUMNS)
    );
  });
};

/**
 * Registers `vespiary messaging` and its subcommands.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} program - The root command
 * @returns {void}
 */
export const registerMessagingCommands = (io, program) => {
  const messaging = program
    .command('messaging')
    .description('WhatsApp, Telegram, Discord and Slack channels');

  registerListAndAdd(io, messaging);
  registerChannelCommands(io, messaging);
  registerNotify(io, messaging);
  registerPairingCommands(io, messaging);
  registerMessagingSettings(io, messaging);
};
