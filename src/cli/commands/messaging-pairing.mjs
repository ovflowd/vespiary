import { setTimeout as sleep } from 'node:timers/promises';

import { unavailable } from '#core/errors.mjs';

import { choice, enc } from '../arguments.mjs';
import { DEFAULT_PAIR_TIMEOUT_SEC, PAIR_POLL_MS } from '../constants.mjs';
import { bind, clientOptions } from '../context.mjs';
import { onInterrupt } from '../interrupt.mjs';
import { CliExit } from '../prompts.mjs';
import { parseDurationSec } from '../values.mjs';
import { CHANNEL_ID } from './messaging-channels.mjs';

/** @import { Command } from 'commander' */
/** @import { Client, CommandContext, Io } from '../types.d.ts' */

const LISTINGS = /** @type {const} */ ([
  ['groups', 'no groups visible: add the bot to a group first'],
  ['members', 'no members visible'],
]);

const CONNECTION_ACTIONS = /** @type {const} */ ([
  ['connect', 'connect a channel now'],
  ['disconnect', 'disconnect a channel until the next connect or restart'],
  ['logout', 'forget the linked WhatsApp session (pair again afterwards)'],
]);

/**
 * Shows a new pairing code or QR: as a JSON line with `--json`, else as
 * instructions and the QR drawn by the daemon.
 *
 * @param {CommandContext} ctx - The command context
 * @param {string} id - The channel
 * @param {any} state - The pairing state
 * @returns {void}
 */
const showPairing = ({ opts, out, io }, id, state) => {
  if (opts.json) {
    io.stdout.write(
      `${JSON.stringify({ id, status: state.status, qr: state.qr, code: state.code })}\n`
    );

    return;
  }

  if (state.code) {
    out.line(
      `On the phone: WhatsApp → Settings → Linked devices → Link with phone number, enter ${out.style('bold', state.code)}`
    );

    return;
  }

  out.line('Scan with WhatsApp → Settings → Linked devices → Link a device:');
  io.stdout.write(
    io.stdout.isTTY && state.terminal ? state.terminal : `${state.qr}\n`
  );
};

/**
 * Starts pairing a WhatsApp channel and polls until it connects, showing
 * each new QR or phone code. Ctrl-C stops it.
 *
 * @param {CommandContext} ctx - The command context
 * @param {{ client: Client, id: string, timeoutMs: number, phone?: string }}
 * options - The daemon, the channel, how long to wait and an optional phone
 * number
 * @returns {Promise<void>}
 */
const pair = async (ctx, { client, id, timeoutMs, phone }) => {
  using interrupt = onInterrupt();
  const route = `/messaging/channels/${enc(id)}`;
  const deadline = Date.now() + timeoutMs;
  let shown = null;
  let state = await client.post(`${route}/pair`, {
    format: 'terminal',
    ...(phone ? { phone } : {}),
  });

  while (!interrupt.signal.aborted) {
    if (state.status === 'connected') {
      ctx.out.result({ id, status: 'connected' }, () =>
        ctx.out.success(`${id} paired and connected`)
      );

      return;
    }

    const current = state.code ?? state.qr;

    if (current && current !== shown) {
      shown = current;
      showPairing(ctx, id, state);
    }

    if (Date.now() > deadline) {
      throw new CliExit(1, `pairing ${id} timed out (status ${state.status})`);
    }

    try {
      await sleep(PAIR_POLL_MS, undefined, { signal: interrupt.signal });
    } catch {
      break;
    }

    state = await client.get(`${route}/qr`, { format: 'terminal' });
  }

  throw new CliExit(130, 'pairing interrupted');
};

/**
 * The QR in the requested rendering.
 *
 * @param {string} format - terminal, svg or raw
 * @param {any} state - The pairing state
 * @returns {string} The rendering
 */
const qrText = (format, state) => {
  if (format === 'svg') {
    return state.svg;
  }

  return format === 'terminal' ? state.terminal : `${state.qr}\n`;
};

/**
 * Prints the current pairing QR or code once.
 *
 * @param {CommandContext} ctx - The command context
 * @param {string} id - The channel
 * @returns {Promise<void>}
 */
const showQr = async (ctx, id) => {
  const client = await ctx.client();
  // The terminal rendering draws with ANSI colours, which is noise in a file
  // or a log.
  const format = ctx.opts.format ?? (ctx.io.stdout.isTTY ? 'terminal' : 'raw');
  const state = await client.get(`/messaging/channels/${enc(id)}/qr`, {
    format,
  });

  ctx.out.result(state, data => {
    if (data.code) {
      ctx.out.line(`phone pairing code: ${data.code}`);
    } else if (!data.qr) {
      ctx.out.info(
        `no pairing in progress (status ${data.status}): run \`vespiary messaging pair ${id}\``
      );
    } else {
      ctx.io.stdout.write(qrText(format, data));
    }
  });
};

/**
 * Lists the groups or members a channel's bot can see. An empty list from a
 * channel that is not connected is an error, so it does not read as "add
 * the bot to a group".
 *
 * @param {CommandContext} ctx - The command context
 * @param {{ id: string, name: 'groups' | 'members', empty: string }} options
 * - The channel, what to list and the text for an empty list
 * @returns {Promise<void>}
 */
const listVisible = async (ctx, { id, name, empty }) => {
  const client = await ctx.client();
  const route = `/messaging/channels/${enc(id)}`;
  const body = await client.get(`${route}/${name}`);

  if ((body[name] ?? []).length === 0) {
    const channel = await client.get(`${route}/status`);

    if (channel.status !== 'connected') {
      throw unavailable(
        `${id} is ${channel.status}${channel.detail ? `: ${channel.detail}` : ''}`
      );
    }
  }

  ctx.out.result(body, data => {
    /** @type {any[]} */
    const rows = data[name] ?? [];
    const keys = [...new Set(rows.flatMap(row => Object.keys(row)))].filter(
      key => typeof rows[0]?.[key] !== 'object'
    );

    ctx.out.table(
      rows,
      keys.map(key => ({ key })),
      { empty }
    );
  });
};

/**
 * Registers `messaging pair` and `qr`.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} messaging - The `messaging` command
 * @returns {void}
 */
const registerPairing = (io, messaging) => {
  const pairCommand = messaging
    .command('pair')
    .argument('<id>', CHANNEL_ID)
    .option(
      '--phone <number>',
      'link with a phone-number code instead of a QR (international format)'
    )
    .option(
      '--timeout <duration>',
      'give up after (default 5m)',
      parseDurationSec
    )
    .description(
      'pair a WhatsApp channel: shows the QR code here until it connects'
    );

  bind(io, clientOptions(pairCommand), async (ctx, id) => {
    const client = await ctx.client();

    await pair(ctx, {
      client,
      id,
      timeoutMs: (ctx.opts.timeout ?? DEFAULT_PAIR_TIMEOUT_SEC) * 1000,
      phone: ctx.opts.phone,
    });
  });

  const qr = messaging
    .command('qr')
    .argument('<id>', CHANNEL_ID)
    .option(
      '--format <format>',
      'terminal (default on a terminal), svg or raw (default otherwise)',
      choice(['terminal', 'svg', 'raw'], 'format')
    )
    .description(
      'the current pairing QR code of a WhatsApp channel, once (pair waits for the scan)'
    );

  bind(io, clientOptions(qr), showQr);
};

/**
 * Registers `messaging pair`, `qr`, `groups`, `members`, `connect`,
 * `disconnect` and `logout`.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} messaging - The `messaging` command
 * @returns {void}
 */
export const registerPairingCommands = (io, messaging) => {
  registerPairing(io, messaging);

  for (const [name, empty] of LISTINGS) {
    const command = messaging
      .command(name)
      .argument('<id>', CHANNEL_ID)
      .description(`${name} the bot can see`);

    bind(io, clientOptions(command), (ctx, id) =>
      listVisible(ctx, { id, name, empty })
    );
  }

  for (const [name, description] of CONNECTION_ACTIONS) {
    const command = messaging
      .command(name)
      .argument('<id>', CHANNEL_ID)
      .description(description);

    bind(io, clientOptions(command), async (ctx, id) => {
      const client = await ctx.client();
      const result = await client.post(
        `/messaging/channels/${enc(id)}/${name}`
      );

      ctx.out.result(result, data =>
        ctx.out.success(`${id}: ${data?.status ?? name}`)
      );
    });
  }
};
