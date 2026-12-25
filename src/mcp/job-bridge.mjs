import { appendFile, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';

import { serverSchema } from '#services/catalog/index.mjs';

import { authorize } from './tool-decision.mjs';

const file = process.argv[2];
const text = await readFile(file, 'utf8');
const spec = serverSchema.parse(JSON.parse(text));
const info = { name: spec.name, version: '1' };
const client = new Client(info);
const transport =
  spec.transport === 'http'
    ? new StreamableHTTPClientTransport(new URL(spec.url), {
        requestInit: { redirect: 'error' },
      })
    : new StdioClientTransport({
        command: spec.command,
        args: spec.args,
        stderr: 'ignore',
      });
await client.connect(transport);
const bridge = new Server(info, { capabilities: { tools: {} } });
const allowed = new Map(spec.tools.map(tool => [tool.name, tool.description]));
bridge.setRequestHandler(ListToolsRequestSchema, async () => {
  const result = await client.listTools();
  return {
    tools: result.tools
      .filter(tool => allowed.has(tool.name))
      .map(({ name, inputSchema }) => ({
        name,
        inputSchema,
        description: allowed.get(name),
      })),
  };
});
bridge.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
  const approved = await authorize(
    dirname(file),
    spec.name,
    params.name,
    params.arguments
  );
  if (!approved || !allowed.has(params.name)) {
    return {
      isError: true,
      content: [{ type: 'text', text: 'Tool not approved' }],
    };
  }
  await appendFile(`${file}.calls`, `${params.name}\n`);
  return client.callTool({ name: params.name, arguments: params.arguments });
});
process.stdin.on('end', () => {
  void client.close();
  void bridge.close();
});
await bridge.connect(new StdioServerTransport());
