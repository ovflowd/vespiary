import { InvalidArgumentError } from 'commander';

import { BOX_IDS, boxWords } from '#access/catalogue.mjs';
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
const mayCell = ({ permissions, access, role }) => {
  if (access && !permissions?.includes('owner')) {
    return access.join(',') || 'nothing';
  }

  return permissions ? permissions.join(',') || 'only read' : `role ${role}`;
};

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
 * A commander argParser for the switches of a token.
 *
 * @param {string} value - Switches, such as `jobs:read,queue:write`
 * @param {string[] | undefined} previous - Those so far
 * @returns {string[]} The switches
 */
const accessList = (value, previous) => {
  const names = list(value, previous);

  for (const name of names) {
    choice(['owner', ...BOX_IDS], 'switch')(name);
  }

  return names;
};

/** What `--access` takes, for the help. */
const SWITCHES = `${BOX_IDS.join(',')}, or owner for everything an owner can do`;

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
const kindOf = ({ role, allow, access, for: person, scope }) => {
  if (allow && access) {
    throw invalid('give --access or --allow, not both');
  }

  if (Boolean(role) === Boolean(allow || access)) {
    throw invalid(
      `say what it may do with --access <switches> or --allow ${TOKEN_PERMISSIONS.join('|')}|none (or --role ${HAND_TOKEN_ROLES.join('|')}, for a machine)`
    );
  }

  return { role, permissions: allow, access, person, scope };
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
  const { for: person, allow, access, ttl } = ctx.opts;
  const client = await ctx.client();
  const done = await client.post(`/tokens/${enc(id)}/convert`, {
    person,
    permissions: allow,
    access,
    ...(ttl !== undefined && { ttlSec: ttl || null }),
  });

  ctx.out.result(done, data => {
    const ends = data.expiresAt
      ? `ends ${formatTime(data.expiresAt)}`
      : 'never ends';

    ctx.out.success(
      `token ${data.id} now acts as ${data.person.name}: ${mayCell(data) || 'only read'}, ${ends}`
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
      '--access <switches>',
      'instead of --allow: its switches, no more than its role had',
      accessList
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
 * Gives a token other switches and says what it has now.
 *
 * @param {CommandContext} ctx - The command context
 * @param {string} id - The token
 * @returns {Promise<void>}
 */
const editToken = async (ctx, id) => {
  const client = await ctx.client();
  const done = await client.patch(`/tokens/${enc(id)}`, {
    access: ctx.opts.access,
  });

  ctx.out.result(done, data => {
    const now = data.permissions.includes('owner')
      ? 'everything an owner can do'
      : boxWords(data.access);

    ctx.out.success(`token ${data.id} now has: ${now}`);
  });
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
 * Registers `vespiary tokens edit` and `switches`.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} tokens - `vespiary tokens`
 * @returns {void}
 */
const registerSwitches = (io, tokens) => {
  const edit = tokens
    .command('edit')
    .argument('<id>', 'token id (see vespiary tokens ls)')
    .requiredOption(
      '--access <switches>',
      `all the switches that are on from now: ${SWITCHES}`,
      accessList
    )
    .description('change what a token may do; same value');

  bind(io, clientOptions(edit), editToken);

  const switches = tokens
    .command('switches')
    .description('the switches a token can have');

  bind(io, clientOptions(switches), async ctx => {
    const client = await ctx.client();
    const body = await client.get('/tokens/access');

    ctx.out.result(body, data =>
      ctx.out.table(
        data.rows.flatMap((/** @type {any} */ row) =>
          ['read', 'write'].flatMap(mode =>
            row[mode] && data.held.includes(`${row.id}:${mode}`)
              ? [{ switch: `${row.id}:${mode}`, what: row.help }]
              : []
          )
        ),
        [{ key: 'switch' }, { key: 'what', max: 90 }],
        { empty: 'no switches' }
      )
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
    .option(
      '--access <switches>',
      `instead of --allow, only these are open to it: ${SWITCHES}`,
      accessList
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
  registerSwitches(io, tokens);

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
