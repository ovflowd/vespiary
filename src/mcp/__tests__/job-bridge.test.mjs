import assert from 'node:assert/strict';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { it } from 'node:test';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

import { collectCalls, deliver, openToolGate } from '#executor/catalog.mjs';
import { changeCatalog, serverSchema } from '#services/catalog/index.mjs';
import { createTestServices } from '#test/services.mjs';

const program = `
require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
 const {id,method,params}=JSON.parse(line);
 if(id==null)return;
 let result={content:[]};
 if(method==='initialize')result={protocolVersion:params.protocolVersion,serverInfo:{name:'demo',version:'1'},capabilities:{tools:{}}};
 if(method==='tools/list')result={tools:['read','write'].map(name=>({name,inputSchema:{type:'object'}}))};
 console.log(JSON.stringify({jsonrpc:'2.0',id,result}));
});`;

/** @param {string[]} args - Generated bridge command */
async function exercise(args) {
  const client = new Client({ name: 'test', version: '1' });
  await client.connect(
    new StdioClientTransport({ command: process.execPath, args })
  );
  try {
    const result = await client.listTools();
    assert.deepEqual(
      result.tools.map(tool => tool.name),
      ['read']
    );
    assert.equal(result.tools[0].description, 'Reviewed');
    const denied = await client.callTool({ name: 'write' });
    assert.equal(denied.isError, true);
    const ok = await client.callTool({ name: 'read' });
    assert.deepEqual(ok.content, []);
  } finally {
    await client.close();
  }
}

it(
  'filters discovery and direct calls inside a selected isolated job',
  { timeout: 15000 },
  async () => {
    await using fixture = await createTestServices();
    const { services, paths } = fixture;
    const id = 'j_example';
    const { dir } = paths.job(id);
    await mkdir(dir, { recursive: true });
    const runtime = /** @type {any} */ ({
      isolated: true,
      paths,
      ctx: { services },
    });
    const item = /** @type {any} */ ({
      id,
      state: { job: { id, provider: 'claude', projectId: 'p_example' } },
    });
    const run = /** @type {any} */ ({ env: {}, files: [], args: [] });
    const server = serverSchema.parse({
      name: 'demo',
      version: '1',
      publisher: 'test',
      description: 'demo',
      tags: [],
      transport: 'stdio',
      command: process.execPath,
      args: ['-e', program],
      env: {},
      tools: [{ name: 'read', description: 'Reviewed', policy: 'allow' }],
      global: false,
      projects: { p_example: false },
      jobs: { [id]: true },
    });
    await changeCatalog(services, { action: 'save', server });
    await deliver(runtime, item, run, undefined);
    assert.equal(run.files.length, 0);
    const catalog = await services.kv.get('agent-catalog', 'catalog');
    await services.approvals.decide(catalog.servers.demo.approvalId, {
      approve: true,
      roles: ['owner'],
      by: 'owner',
      via: 'socket',
    });
    await deliver(runtime, item, run, undefined);
    const entry = JSON.parse(run.files[0].content).mcpServers.demo;
    await exercise(entry.args);
    // A restarted daemon knows only what the saved state holds.
    await item.state.closeCatalog();
    const saved = JSON.stringify(item.state);
    item.state = JSON.parse(saved);
    await openToolGate(runtime, item);
    await exercise(entry.args);
    const calls = await readFile(
      join(item.state.catalogRoot, 'demo.json.calls'),
      'utf8'
    );
    assert.equal(calls, 'read\nread\n');
    await collectCalls(runtime, item);
    const snapshot = await services.kv.get('catalog-jobs', id);
    assert.deepEqual(snapshot.servers[0].used, ['read', 'read']);
  }
);
