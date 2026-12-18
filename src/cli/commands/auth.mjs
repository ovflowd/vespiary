import { enc } from '../arguments.mjs';
import { bind, clientOptions } from '../context.mjs';
import {
  createInvite,
  INVITE_COLUMNS,
  inviteOptions,
  PASSKEY_COLUMNS,
  personCell,
} from './people-access.mjs';

/** @import { Command } from 'commander' */
/** @import { Column, Io } from '../types.d.ts' */

/** @type {Column[]} */
const SESSION_COLUMNS = [
  { key: 'id', max: 16 },
  { key: 'person', get: personCell },
  { key: 'label', label: 'passkey' },
  { key: 'ip' },
  { key: 'userAgent', label: 'browser', max: 40 },
  { key: 'lastSeen', label: 'last seen', from: 'lastSeenAt', format: 'time' },
  { key: 'expires', from: 'expiresAt', format: 'time' },
];

/**
 * Registers `auth rename` and `move`.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} auth - The `auth` command
 * @returns {void}
 */
const registerPasskeyChanges = (io, auth) => {
  const rename = auth
    .command('rename')
    .argument('<id>', 'passkey id')
    .argument('<label>', 'its new name')
    .description('rename a passkey');

  bind(io, clientOptions(rename), async (ctx, id, label) => {
    const client = await ctx.client();
    const passkey = await client.patch(`/auth/passkeys/${enc(id)}`, {
      label,
    });

    ctx.out.result(passkey, data =>
      ctx.out.success(`renamed passkey ${data.id} to ${data.label}`)
    );
  });

  const move = auth
    .command('move')
    .argument('<id>', 'passkey id')
    .argument('<person>', "the person's name")
    .description('give a passkey to another person');

  bind(io, clientOptions(move), async (ctx, id, person) => {
    const client = await ctx.client();
    const passkey = await client.patch(`/auth/passkeys/${enc(id)}`, {
      person,
    });

    ctx.out.result(passkey, data =>
      ctx.out.success(`passkey ${data.label} is ${data.person?.name}'s now`)
    );
  });
};

/**
 * Registers `auth passkeys`, `rename`, `move`, `revoke` and `invite`.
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

  registerPasskeyChanges(io, auth);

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
    .requiredOption('--person <name>', 'whose passkey it adds')
    .description(
      'one-time link that adds a passkey for a person, as `people invite`'
    );

  bind(io, clientOptions(inviteOptions(invite)), ctx =>
    createInvite(ctx, ctx.opts.person)
  );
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
