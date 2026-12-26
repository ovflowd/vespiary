import { readFile, writeFile } from 'node:fs/promises';

import { connectionKind } from '#web/lib/terms.mjs';

import { bind, clientOptions } from '../context.mjs';
import { askTerms } from '../terms.mjs';

/** @import { Io } from '../types.d.ts' */
/** @import { Command } from 'commander' */

/** @param {Io} io - Streams
 * @param {Command} program - CLI */
export function registerCatalogCommands(io, program) {
  const group = program
    .command('mcp-servers')
    .description('manage job MCP servers and skill hubs');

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
        .option('--accept-terms', 'accept publisher and service terms')
        .argument('<file>', 'JSON action file')
        .description('apply a catalog action from a JSON file')
    ),
    async (ctx, file) => {
      const client = await ctx.client();
      const raw = await readFile(file, 'utf8');
      const body = JSON.parse(raw);
      const kind = connectionKind(route, body);
      if (kind) {
        const receipt = await askTerms(ctx, kind);
        Object.assign(body, receipt);
      }
      const result = await client.post(route, body);
      ctx.out.result(result, () => ctx.out.success('Catalog updated'));
    }
  );
  mirrors(io, group);
}
const route = '/mcp-servers';
/** @param {Io} io - Streams
 * @param {Command} group - Catalog CLI */
function mirrors(io, group) {
  for (const action of ['import', 'export']) {
    bind(
      io,
      clientOptions(
        group
          .command(action)
          .argument('<hub>', 'configured hub name')
          .argument('<file>', 'path to tar bundle')
          .description(`${action} a hub tar bundle`)
      ),
      async (ctx, name, file) => {
        const client = await ctx.client();
        if (action === 'import') {
          const bundle = await readFile(file, 'base64');
          await client.post(route, { action, name, bundle });
        } else {
          const result = await client.post(route, { action, name });
          await writeFile(file, Buffer.from(result.bundle, 'base64'), {
            flag: 'wx',
            mode: 0o600,
          });
        }
        ctx.out.result({ ok: true }, () =>
          ctx.out.success(`Hub ${action} complete`)
        );
      }
    );
  }
}
