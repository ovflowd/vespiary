import { HOUR_MS } from '#core/constants.mjs';

import { enc } from '../arguments.mjs';
import { bind, clientOptions } from '../context.mjs';
import { formatTime } from '../format.mjs';
import { parseDurationSec } from '../values.mjs';

/** @import { Command } from 'commander' */
/** @import { Column, CommandContext, Io } from '../types.d.ts' */

const HOUR_SEC = HOUR_MS / 1000;

/** @type {Column[]} */
const PASSKEY_COLUMNS = [
  { key: 'id', max: 24 },
  { key: 'label' },
  { key: 'created', from: 'createdAt', format: 'time' },
  { key: 'lastUsed', label: 'last used', from: 'lastUsedAt', format: 'time' },
  { key: 'transports' },
];

/** @type {Column[]} */
const SESSION_COLUMNS = [
  { key: 'id', max: 16 },
  { key: 'label', label: 'passkey' },
  { key: 'ip' },
  { key: 'userAgent', label: 'browser', max: 40 },
  { key: 'lastSeen', label: 'last seen', from: 'lastSeenAt', format: 'time' },
  { key: 'expires', from: 'expiresAt', format: 'time' },
];

/** @type {Column[]} */
const INVITE_COLUMNS = [
  { key: 'idHash', label: 'id' },
  { key: 'label' },
  { key: 'expires', from: 'expiresAt', format: 'time' },
];

/**
 * Creates a one-time passkey invite.
 *
 * @param {CommandContext} ctx - The command context
 * @returns {Promise<void>}
 */
const createInvite = async ctx => {
  const client = await ctx.client();
  const invite = await client.post('/auth/invites', {
    label: ctx.opts.label,
    ...(ctx.opts.ttl
      ? { ttlHours: Math.max(1, Math.ceil(ctx.opts.ttl / HOUR_SEC)) }
      : {}),
  });

  ctx.out.result(invite, data => {
    ctx.out.line(data.url ?? `invite code: ${data.code}`);
    ctx.out.line(
      ctx.out.style(
        'dim',
        `for ${data.label}, expires ${formatTime(data.expiresAt)}; usable once`
      )
    );
  });
};

/**
 * Registers `auth passkeys`, `revoke` and `invite`.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} auth - The `auth` command
 * @returns {void}
 */
const registerPasskeys = (io, auth) => {
  const passkeys = auth
    .command('passkeys')
    .description('list registered passkeys');

  bind(io, clientOptions(passkeys), async ctx => {
    const client = await ctx.client();
    const body = await client.get('/auth/passkeys');

    ctx.out.result(body, data =>
      ctx.out.table(data.passkeys, PASSKEY_COLUMNS, {
        empty:
          'no passkeys yet: run `vespiary setup-code` and open the dashboard',
      })
    );
  });

  const revoke = auth
    .command('revoke')
    .argument('<id>', 'passkey id')
    .description('delete a passkey and its sessions');

  bind(io, clientOptions(revoke, { yes: true }), async (ctx, id) => {
    await ctx.confirm(`Delete passkey ${id}? Its sessions end too.`);

    const client = await ctx.client();

    await client.delete(`/auth/passkeys/${enc(id)}`);
    ctx.out.result({ id, revoked: true }, () =>
      ctx.out.success(`revoked passkey ${id}`)
    );
  });

  const invite = auth
    .command('invite')
    .option(
      '--label <label>',
      'who or which device the passkey is for',
      'invited'
    )
    .option(
      '--ttl <duration>',
      'validity, 1h to 30d (default 24h)',
      parseDurationSec
    )
    .description('one-time link to register another passkey');

  bind(io, clientOptions(invite), createInvite);
};

/**
 * Registers `auth sessions` and `logout`.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} auth - The `auth` command
 * @returns {void}
 */
const registerSessions = (io, auth) => {
  const sessions = auth
    .command('sessions')
    .description('list dashboard sessions');

  bind(io, clientOptions(sessions), async ctx => {
    const client = await ctx.client();
    const body = await client.get('/auth/sessions');

    ctx.out.result(body, data =>
      ctx.out.table(data.sessions, SESSION_COLUMNS, { empty: 'no sessions' })
    );
  });

  const logout = auth
    .command('logout')
    .argument('<session-id>', 'id from `auth sessions`')
    .description('end one dashboard session');

  bind(io, clientOptions(logout), async (ctx, id) => {
    const client = await ctx.client();

    await client.delete(`/auth/sessions/${enc(id)}`);
    ctx.out.result({ id, revoked: true }, () =>
      ctx.out.success('session ended')
    );
  });
};

/**
 * Registers `auth invites`, `uninvite` and `logout-all`.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} auth - The `auth` command
 * @returns {void}
 */
const registerInvites = (io, auth) => {
  const invites = auth.command('invites').description('open passkey invites');

  bind(io, clientOptions(invites), async ctx => {
    const client = await ctx.client();
    const body = await client.get('/auth/invites');

    ctx.out.result(body, data =>
      ctx.out.table(data.invites, INVITE_COLUMNS, { empty: 'no open invites' })
    );
  });

  const uninvite = auth
    .command('uninvite')
    .argument('<id>', 'invite id from `auth invites`')
    .description('withdraw an open passkey invite');

  bind(io, clientOptions(uninvite), async (ctx, id) => {
    const client = await ctx.client();
    const result = await client.delete(`/auth/invites/${enc(id)}`);

    ctx.out.result(result, () => ctx.out.success('invite withdrawn'));
  });

  const logoutAll = auth
    .command('logout-all')
    .description('end every dashboard session');

  bind(io, clientOptions(logoutAll, { yes: true }), async ctx => {
    await ctx.confirm('End every dashboard session?');

    const client = await ctx.client();
    const result = await client.post('/auth/sessions/revoke-all');

    ctx.out.result(result, data =>
      ctx.out.success(`ended ${data.revoked ?? 'all'} session(s)`)
    );
  });
};

/**
 * Registers `vespiary auth`: dashboard passkeys, invites and sessions.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} program - The root command
 * @returns {void}
 */
export const registerAuthCommands = (io, program) => {
  const auth = program
    .command('auth')
    .description('dashboard passkeys, invites and sessions');

  registerPasskeys(io, auth);
  registerSessions(io, auth);
  registerInvites(io, auth);
};
