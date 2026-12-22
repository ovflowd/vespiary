import { TOKEN_ROLES } from '#services/constants.mjs';

import { choice, enc } from '../arguments.mjs';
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

/** @type {Column[]} */
const TOKEN_COLUMNS = [
  { key: 'id' },
  { key: 'label' },
  { key: 'role' },
  { key: 'scope' },
  { key: 'created', from: 'createdAt', format: 'time' },
  { key: 'by', from: 'createdBy' },
  { key: 'lastUsed', label: 'last used', from: 'lastUsedAt', format: 'time' },
  { key: 'expires', get: expiresCell },
  { key: 'revoked', format: 'flag' },
];

/**
 * Creates a token and prints it once, its note on stderr so stdout holds
 * only the token.
 *
 * @param {CommandContext} ctx - The command context
 * @returns {Promise<void>}
 */
const createToken = async ctx => {
  const client = await ctx.client();
  const created = await client.post('/tokens', {
    label: ctx.opts.label ?? `${ctx.opts.role} token`,
    role: ctx.opts.role,
    ...(ctx.opts.ttl ? { ttlSec: ctx.opts.ttl } : {}),
    ...(ctx.opts.scope ? { scope: ctx.opts.scope } : {}),
  });

  ctx.out.result(created, data => {
    const note = ctx.out.style(
      'dim',
      `token ${data.id} (${data.role}); it is not shown again`,
      ctx.io.stderr
    );

    ctx.out.line(data.token);
    ctx.io.stderr.write(`${note}\n`);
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
    .requiredOption(
      '--role <role>',
      TOKEN_ROLES.join('|'),
      choice(TOKEN_ROLES, 'role')
    )
    .option('--label <label>', 'what it is for')
    .option(
      '--ttl <duration>',
      'expiry such as 30d (default: never)',
      parseDurationSec
    )
    .option('--scope <scope>', 'optional scope, e.g. job:<id>')
    .description('create a token (shown once)');

  bind(io, clientOptions(create), createToken);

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
