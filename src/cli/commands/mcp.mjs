import { TOKEN_ROLES } from '#services/constants.mjs';

import { choice } from '../arguments.mjs';
import { bind } from '../context.mjs';

/** @import { Command } from 'commander' */
/** @import { Column, Io } from '../types.d.ts' */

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
 * Registers `vespiary mcp tools`: the MCP tools a role sees (what an MCP
 * client connected with such a token can call).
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
    .option('--json', 'print JSON')
    .description('list the tools a token role can call');

  bind(io, tools, async ctx => {
    const { toolsFor } = await import('#mcp/server.mjs');
    const list = toolsFor(ctx.opts.role).map(tool => ({
      name: tool.name,
      access: tool.access,
      description: tool.description,
    }));

    ctx.out.result({ role: ctx.opts.role, tools: list }, data =>
      ctx.out.table(data.tools, TOOL_COLUMNS, {
        empty: `the ${data.role} role sees no tools`,
      })
    );
  });
};
