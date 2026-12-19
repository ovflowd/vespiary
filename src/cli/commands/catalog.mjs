import { readFile } from 'node:fs/promises';

import { bind, clientOptions } from '../context.mjs';

/** @param {import('../types.d.ts').Io} io - Streams
 * @param {import('commander').Command} program - CLI */
export function registerCatalogCommands(io, program) {
  const group = program
    .command('mcp-servers')
    .description('manage job MCP servers and skill hubs');
  const route = '/mcp-servers';
  bind(
    io,
    clientOptions(
      group
        .command('ls')
        .description('review declarations, revisions and skill files')
    ),
    async ctx => {
      const client = await ctx.client();
      const result = await client.get(route);
      ctx.out.result(result, () =>
        ctx.out.line(JSON.stringify(result, null, 2))
      );
    }
  );
  bind(
    io,
    clientOptions(
      group
        .command('apply')
        .argument('<file>', 'JSON action file')
        .description('apply a catalog action from a JSON file')
    ),
    async (ctx, file) => {
      const client = await ctx.client();
      const raw = await readFile(file, 'utf8');
      const result = await client.post(route, JSON.parse(raw));
      ctx.out.result(result, () => ctx.out.success('Catalog updated'));
    }
  );
}
