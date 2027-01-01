import { InvalidArgumentError } from 'commander';

import { invalid } from '#core/errors.mjs';
import { HAND_TOKEN_ROLES, TOKEN_PERMISSIONS } from '#services/constants.mjs';

import { choice, enc, list } from '../arguments.mjs';
import { bind, clientOptions } from '../context.mjs';
import { formatTime } from '../format.mjs';
import { parseDurationSec } from '../values.mjs';

/** @import { Command } from 'commander' */
/** @import { Column, CommandContext, Io } from '../types.d.ts' */

/**
 * When a token expires.
 *
 * @param {any} row - The token
 * @returns {string} The relative time, or `never`
 */
const expiresCell = row =>
  row.expiresAt ? formatTime(row.expiresAt) : 'never';

/**
 * Whose a token is. The ones Vespiary makes, for jobs and machines, are said
 * by their scope and role.
 *
 * @param {any} row - The token
 * @returns {string} The person, or that it belongs to nobody
 */
const whoseCell = ({ person, scope, role }) => {
  if (person) {
    return person.name;
  }

  return scope || role === 'node' ? '' : 'nobody';
};

/**
 * What a token may do: its list, or the role of one that has no person.
 *
 * @param {any} row - The token
 * @returns {string} e.g. `approve,queue`
 */
const mayCell = ({ permissions, role }) =>
  permissions ? permissions.join(',') || 'only read' : `role ${role}`;

/** @type {Column[]} */
const TOKEN_COLUMNS = [
  { key: 'id' },
  { key: 'label' },
  { key: 'whose', get: whoseCell },
  { key: 'may', get: mayCell },
  { key: 'scope' },
  { key: 'created', from: 'createdAt', format: 'time' },
  { key: 'lastUsed', label: 'last used', from: 'lastUsedAt', format: 'time' },
  { key: 'expires', get: expiresCell },
  { key: 'revoked', format: 'flag' },
];

/**
 * A commander argParser for what a token may do.
 *
 * @param {string} value - Permissions, or `none`
 * @param {string[] | undefined} previous - Those so far
 * @returns {string[]} The permissions
 */
const permissionList = (value, previous) => {
  const names = list(value, previous).filter(name => name !== 'none');

  for (const name of names) {
    choice(TOKEN_PERMISSIONS, 'permission')(name);
  }

  return names;
};

/**
 * A commander argParser for how long a token lives.
 *
 * @param {string} value - A duration, or `never`
 * @returns {number} The seconds, 0 for good: commander turns a null into an
 * empty text
 */
const lifetime = value => {
  if (value === 'never') {
    return 0;
  }

  const seconds = parseDurationSec(value);

  if (seconds < 60) {
    throw new InvalidArgumentError('a token lives a minute at least');
  }

  return seconds;
};

/**
 * What a new token is to be: somebody's, or one with a role. The server
 * refuses what does not go together, so nothing given is left out here.
 *
 * @param {Record<string, any>} opts - The options
 * @returns {Record<string, unknown>} That part of the request
 */
const kindOf = ({ role, allow, for: person, scope }) => {
  if (Boolean(role) === Boolean(allow)) {
    throw invalid(
      `say what it may do with --allow ${TOKEN_PERMISSIONS.join('|')}|none (or --role ${HAND_TOKEN_ROLES.join('|')}, for a machine)`
    );
  }

  return { role, permissions: allow, person, scope };
};

/**
 * Creates a token and prints it once, its note on stderr so stdout holds
 * only the token.
 *
 * @param {CommandContext} ctx - The command context
 * @returns {Promise<void>}
 */
const createToken = async ctx => {
  const { label, role, ttl } = ctx.opts;
  const kind = kindOf(ctx.opts);
  const client = await ctx.client();
  const created = await client.post('/tokens', {
    label: label ?? (role ? `${role} token` : 'made on the server'),
    ...kind,
    ...(ttl !== undefined && { ttlSec: ttl || null }),
  });

  ctx.out.result(created, data => {
    const what = data.person ? `acts as ${data.person.name}` : data.role;
    const ends = data.expiresAt
      ? `, ends ${formatTime(data.expiresAt)}`
      : ', never ends';
    const note = ctx.out.style(
      'dim',
      `token ${data.id} (${what}${ends}); it is not shown again`,
      ctx.io.stderr
    );

    ctx.out.line(data.token);
    ctx.io.stderr.write(`${note}\n`);
  });
};

/**
 * Turns an old role token into a person's and says what that gave.
 *
 * @param {CommandContext} ctx - The command context
 * @param {string} id - The token
 * @returns {Promise<void>}
 */
const convertToken = async (ctx, id) => {
  const { for: person, allow, ttl } = ctx.opts;
  const client = await ctx.client();
  const done = await client.post(`/tokens/${enc(id)}/convert`, {
    person,
    permissions: allow,
    ...(ttl !== undefined && { ttlSec: ttl || null }),
  });

  ctx.out.result(done, data => {
    const ends = data.expiresAt
      ? `ends ${formatTime(data.expiresAt)}`
      : 'never ends';

    ctx.out.success(
      `token ${data.id} now acts as ${data.person.name}: ${data.permissions.join(',') || 'only read'}, ${ends}`
    );
    ctx.out.line(
      `Its program keeps the same value. Whoever holds it reads ${data.person.name}'s private chats and, where the list allows, approves as them, landings included.`
    );
    ctx.out.line(
      `Ended with it: ${data.joinCodes} unused join code(s), ${data.drops} queued file drop(s).`
    );
  });
};

/**
 * Registers `vespiary tokens convert`.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} tokens - `vespiary tokens`
 * @returns {void}
 */
const registerConvert = (io, tokens) => {
  const convert = tokens
    .command('convert')
    .argument('<id>', 'token id (see vespiary tokens ls)')
    .option(
      '--for <name>',
      'whose it becomes: whoever made it, if a person did (default: the owner, if only one)'
    )
    .option(
      '--allow <permissions>',
      'what it may do as them, or none (default, and at most: none for observer; ask,request,queue,steer,operate for operator; owner for admin)',
      permissionList
    )
    .option(
      '--ttl <duration>',
      'how long it lives from now, such as 30d, or never: not past the end it had (default: 90d)',
      lifetime
    )
    .description('turn an old token with a role into a person’s; same value');

  bind(io, clientOptions(convert), convertToken);
};

/**
 * Registers `vespiary tokens allow`, which ends what the token guard held at
 * an address.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} tokens - `vespiary tokens`
 * @returns {void}
 */
const registerAllow = (io, tokens) => {
  const allow = tokens
    .command('allow')
    .argument('<id>', 'token id (see vespiary tokens ls)')
    .argument('<address>', 'where the guard held it')
    .description('let a token act from an address the token guard held');

  bind(io, clientOptions(allow), async (ctx, id, address) => {
    const client = await ctx.client();

    await client.post(`/tokens/${enc(id)}/allow`, { address });
    ctx.out.result({ id, address, allowed: true }, () =>
      ctx.out.success(`${id} may act from ${address}`)
    );
  });
};

/**
 * Registers `vespiary tokens`: API tokens for remote CLIs, MCP clients and
 * satellites.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} program - The root command
 * @returns {void}
 */
export const registerTokenCommands = (io, program) => {
  const tokens = program
    .command('tokens')
    .description('API tokens for remote CLIs, MCP clients and satellites');
  const ls = tokens
    .command('ls')
    .alias('list')
    .option('--all', 'include revoked and expired')
    .description('list tokens');

  bind(io, clientOptions(ls), async ctx => {
    const client = await ctx.client();
    const body = await client.get('/tokens', { all: ctx.opts.all });

    ctx.out.result(body, data =>
      ctx.out.table(data.tokens, TOKEN_COLUMNS, { empty: 'no tokens' })
    );
  });

  const create = tokens
    .command('create')
    .option('--for <name>', 'whose it is (default: the owner, if only one)')
    .option(
      '--allow <permissions>',
      `what it may do as them: ${TOKEN_PERMISSIONS.join(',')} (ask: nothing with a token yet; owner: everything an owner can do) or none to only read`,
      permissionList
    )
    .option('--label <label>', 'what it is for')
    .option(
      '--ttl <duration>',
      'how long it lives, such as 30d, or never (default: 90d with --allow, never with --role)',
      lifetime
    )
    .option(
      '--role <role>',
      `instead of --allow, for a machine: ${HAND_TOKEN_ROLES.join('|')}`,
      choice(HAND_TOKEN_ROLES, 'role')
    )
    .option('--scope <scope>', 'optional scope with --role, e.g. node:<id>')
    .description('create a token (shown once)');

  bind(io, clientOptions(create), createToken);

  registerConvert(io, tokens);
  registerAllow(io, tokens);

  const revoke = tokens
    .command('revoke')
    .argument('<id>', 'token id (see vespiary tokens ls)')
    .description('revoke a token');

  bind(io, clientOptions(revoke), async (ctx, id) => {
    const client = await ctx.client();

    await client.delete(`/tokens/${enc(id)}`);
    ctx.out.result({ id, revoked: true }, () =>
      ctx.out.success(`revoked ${id}`)
    );
  });
};
