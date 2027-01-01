import { z } from 'zod';

import { invalid } from '#core/errors.mjs';
import { DEFAULT_STDIO_ROLE, STDIO_ROLES } from '#mcp/constants.mjs';
import { TOKEN_ROLES } from '#services/constants.mjs';

import { choice, enc } from '../arguments.mjs';
import { bind, clientOptions } from '../context.mjs';
import { escapeControls } from '../format.mjs';

/** @import { Command } from 'commander' */
/** @import { Column, CommandContext, Io } from '../types.d.ts' */

/**
 * The first sentence of a tool's description.
 *
 * @param {any} row - The tool
 * @returns {string} The sentence
 */
const summaryCell = row => String(row.description).split(/(?<=\.)\s/)[0] ?? '';

/** @type {Column[]} */
const TOOL_COLUMNS = [
  { key: 'name' },
  { key: 'access' },
  { key: 'description', get: summaryCell, max: 90 },
];

/**
 * The roles a client's live grants carry.
 *
 * @param {any} row - The client
 * @returns {string} The roles, or `none`
 */
const grantsCell = row =>
  [
    ...new Set(
      row.grants.map(
        (/** @type {any} */ grant) =>
          [...(grant.permissions ?? []), ...(grant.access ?? [])].join('+') ||
          grant.role
      )
    ),
  ].join(', ') || 'none';

/** @type {Column[]} */
const CLIENT_COLUMNS = [
  { key: 'id' },
  { key: 'name', max: 40 },
  { key: 'grants', get: grantsCell },
  { key: 'created', from: 'createdAt', format: 'time' },
  { key: 'lastUsed', label: 'last used', from: 'lastUsedAt', format: 'time' },
];

/**
 * Writes a line to stderr: stdout carries only the protocol.
 *
 * @param {CommandContext} ctx - The command context
 * @param {string} text - The line
 * @returns {void}
 */
const warnOn = (ctx, text) => {
  ctx.io.stderr.write(`${escapeControls(text)}\n`);
};

/**
 * Serves MCP over stdio, relaying to the daemon until stdin closes.
 *
 * @param {CommandContext} ctx - The command context
 * @returns {Promise<void>}
 */
const serve = async ctx => {
  if (!ctx.opts.stdio) {
    throw invalid('pass --stdio: MCP over HTTP is the daemon itself, at /mcp');
  }

  const client = await ctx.client();
  const socket = client.target.kind === 'socket';

  if (ctx.opts.role && !socket) {
    throw invalid(
      "--role lowers the unix socket's admin role; over --url the token's role applies"
    );
  }

  const { serveStdio } = await import('#mcp/stdio.mjs');

  await serveStdio({
    target: client.target,
    // The client behind this relay is a model: it gets admin, which also
    // approves agents' approvals and turns capabilities on, only when asked.
    role: socket ? (ctx.opts.role ?? DEFAULT_STDIO_ROLE) : null,
    stdin: ctx.io.stdin,
    stdout: ctx.io.stdout,
    warn: warnOn.bind(null, ctx),
  });
};

/**
 * Registers `vespiary mcp clients`: the MCP clients that signed in with
 * OAuth, and removing them.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} mcp - The `mcp` command
 * @returns {void}
 */
const registerClientCommands = (io, mcp) => {
  const clients = mcp
    .command('clients')
    .description('MCP clients that signed in with OAuth');
  const ls = clients
    .command('ls')
    .alias('list')
    .description('list registered clients and their grants');

  bind(io, clientOptions(ls), async ctx => {
    const client = await ctx.client();
    const body = await client.get('/mcp/clients');

    ctx.out.result(body, data =>
      ctx.out.table(data.clients, CLIENT_COLUMNS, {
        empty: 'no MCP client signed in with OAuth',
      })
    );
  });

  const rm = clients
    .command('rm')
    .alias('remove')
    .argument('<id>', 'client id (see vespiary mcp clients ls)')
    .description('remove a client and revoke every token it holds');

  bind(io, clientOptions(rm, { yes: true }), async (ctx, id) => {
    await ctx.confirm(`Remove MCP client ${id} and revoke its tokens?`);
    const client = await ctx.client();

    await client.delete(`/mcp/clients/${enc(id)}`);
    ctx.out.result({ id, removed: true }, () =>
      ctx.out.success(`removed ${id}`)
    );
  });
};

/**
 * Registers `vespiary mcp`: the tools a role sees, the local stdio server
 * and the OAuth clients.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} program - The root command
 * @returns {void}
 */
export const registerMcpCommands = (io, program) => {
  const mcp = program
    .command('mcp')
    .description("Vespiary's MCP server at <url>/mcp");
  const tools = mcp
    .command('tools')
    .option(
      '--role <role>',
      TOKEN_ROLES.join('|'),
      choice(TOKEN_ROLES, 'role'),
      'admin'
    )
    .option('--json', 'print JSON, with each input schema')
    .description('list the tools a token role can call, as it sees them');

  bind(io, tools, async ctx => {
    const { toolsFor, toolView } = await import('#mcp/server.mjs');
    const role = ctx.opts.role;
    const list = toolsFor(role).map(tool => {
      const view = toolView(tool, { role });

      return {
        name: tool.name,
        access: tool.access,
        description: view.description,
        inputSchema: z.toJSONSchema(view.input, {
          target: 'draft-7',
          io: 'input',
        }),
      };
    });

    ctx.out.result({ role: ctx.opts.role, tools: list }, data =>
      ctx.out.table(data.tools, TOOL_COLUMNS, {
        empty: `the ${data.role} role sees no tools`,
      })
    );
  });

  const stdio = mcp
    .command('serve')
    .option('--stdio', 'speak MCP on stdin and stdout')
    .option(
      '--role <role>',
      `act as ${STDIO_ROLES.join('|')} over the unix socket (default ${DEFAULT_STDIO_ROLE})`,
      choice(STDIO_ROLES, 'role')
    )
    .description(
      'a local MCP server for clients that start one, relaying to the daemon'
    );

  bind(io, clientOptions(stdio), serve);
  registerClientCommands(io, mcp);
};
