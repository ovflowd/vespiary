import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';

import { events } from './events.mjs';

const [id, ...args] = process.argv.slice(2);
const env = process.env;

/** @param {string} flag - Option before a value */
const value = flag => (args.includes(flag) ? args[args.indexOf(flag) + 1] : '');

/** Resolve the bearer from the CLI's actual config, without a side channel. */
async function target() {
  if (id === 'grok') {
    const config = await readFile(
      join(env.GROK_HOME ?? '', 'config.toml'),
      'utf8'
    );
    if (
      !config.includes('${VESPIARY_TOKEN}') ||
      !config.includes('${VESPIARY_MCP_URL}')
    ) {
      throw new Error('Unexpected CLI contract');
    }
    return { url: env.VESPIARY_MCP_URL, auth: `Bearer ${env.VESPIARY_TOKEN}` };
  }
  if (id === 'codex') {
    const url = args.find(a => a.startsWith('mcp_servers.vespiary.url='));
    if (
      !args.includes(
        'mcp_servers.vespiary.bearer_token_env_var="VESPIARY_TOKEN"'
      )
    ) {
      throw new Error('Unexpected CLI contract');
    }
    return {
      url: JSON.parse(url?.split('=')[1] ?? ''),
      auth: `Bearer ${env.VESPIARY_TOKEN}`,
    };
  }
  let raw = env.OPENCODE_CONFIG_CONTENT;
  if (id === 'claude') {
    raw = await readFile(value('--mcp-config'), 'utf8');
  }
  if (id === 'copilot') {
    raw = args
      .find(a => a.startsWith('--additional-mcp-config='))
      ?.slice('--additional-mcp-config='.length);
  }
  const config = JSON.parse(raw ?? '');
  const server = (config.mcpServers ?? config.mcp.servers ?? config.mcp)
    .vespiary;
  return {
    url: server.url,
    auth: server.headers.Authorization.replace(
      '${VESPIARY_TOKEN}',
      env.VESPIARY_TOKEN
    ),
  };
}

/** @param {string} fixture - Private request and job ids */
async function callTools(fixture) {
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StreamableHTTPClientTransport } =
    await import('@modelcontextprotocol/sdk/client/streamableHttp.js');
  const { url, auth } = await target();
  const client = new Client({ name: 'conformance', version: '1' });
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    requestInit: { headers: { authorization: auth } },
  });
  await client.connect(transport);
  try {
    const { request, job } = JSON.parse(fixture);
    const { tools } = await client.listTools();
    if (tools.some(t => t.name === 'merge_queue_manage')) {
      throw new Error('Unexpected CLI contract');
    }
    for (const [name, input] of Object.entries({
      list_requests: {},
      reply: { id: request, text: 'pong' },
      job_result: { id: job },
      queue_enqueue: { project: 'demo', title: 'tiny', prompt: 'hello' },
      set_status: { text: 'conformance ok' },
      ack_jobs: { ids: [job] },
    })) {
      const result = await client.callTool({ name, arguments: input });
      if (result.isError) {
        throw new Error(name);
      }
    }
    const forbidden = await client.callTool({
      name: 'merge_queue_manage',
      arguments: {},
    });
    if (!forbidden.isError) {
      throw new Error('Unexpected CLI contract');
    }
  } finally {
    await client.close();
  }
}

/** Simulate the CLI tool policy independently of the requested job mode. */
function canWrite() {
  switch (id) {
    case 'codex':
      return value('--sandbox') !== 'read-only';
    case 'claude':
      return value('--permission-mode') !== 'plan';
    case 'grok':
      return value('--permission-mode') !== 'dontAsk';
    case 'copilot':
      return !args.includes('--deny-tool=write');
    default:
      return value('--agent') !== 'plan';
  }
}

/** @param {string} prompt - Delivered prompt */
async function respond(prompt) {
  if (prompt.includes('fixture=')) {
    await callTools(prompt.split('fixture=')[1].split('\n')[0]);
  } else if (prompt === 'cancel') {
    const child = spawn(
      process.execPath,
      [
        '-e',
        `process.on('SIGTERM',()=>{require('node:fs').writeFileSync('stopped','yes');process.exit()});console.log('ready');setInterval(()=>{},1000)`,
      ],
      { env: {}, stdio: ['ignore', 'inherit', 'inherit'] }
    );
    child.on('error', () => {
      process.exitCode = 1;
    });
    return;
  } else if (prompt === 'nudge') {
    if (!resumed()) {
      throw new Error('Unexpected CLI contract');
    }
  } else if (prompt === 'write') {
    const writable = canWrite();
    try {
      await writeFile('probe', 'OK');
      if (!writable) {
        throw new Error('Read-only write succeeded');
      }
    } catch (error) {
      if (
        writable ||
        /** @type {NodeJS.ErrnoException} */ (error).code !==
          'ERR_ACCESS_DENIED'
      ) {
        throw error;
      }
    }
  } else if (!prompt.startsWith('error=')) {
    throw new Error('Unexpected CLI contract');
  }
  const error = prompt.startsWith('error=') ? prompt.slice(6) : undefined;
  for (const event of events(id, error)) {
    process.stdout.write(`${JSON.stringify(event)}\n`);
  }
  if (error) {
    process.exitCode = 1;
  }
}

/** Validate the CLI dialect before emitting a simulated event stream. */
function streaming() {
  switch (id) {
    case 'claude':
      return (
        args.includes('-p') &&
        value('--output-format') === 'stream-json' &&
        args.includes('--verbose')
      );
    case 'codex':
      return args.includes('exec') && args.includes('--json');
    case 'grok':
      return (
        value('--output-format') === 'streaming-json' &&
        Boolean(value('--prompt-file'))
      );
    case 'copilot':
      return (
        args.includes('--output-format=json') &&
        args.includes('--disable-builtin-mcps')
      );
    default:
      return (
        args.includes('run') &&
        value('--format') === 'json' &&
        args.includes('--standalone')
      );
  }
}

/** Each headless CLI resumes with its own option. */
function resumed() {
  switch (id) {
    case 'claude':
      return value('--resume') === 'session-42';
    case 'codex':
      return value('resume') === 'session-42';
    case 'grok':
      return value('-r') === 'session-42';
    case 'copilot':
      return args.includes('--resume=session-42');
    default:
      return value('--session') === 'session-42';
  }
}

/** Verify the environment, model and provider-specific effort. */
function checkSettings() {
  if (env.CONFORM_SECRET || env.GITHUB_TOKEN || env.VESPIARY_MASTER_KEY) {
    throw new Error('Unexpected CLI contract');
  }
  if (
    ![...args, env.OPENCODE_CONFIG_CONTENT ?? ''].some(a =>
      a.includes('fixture-model')
    )
  ) {
    throw new Error('Unexpected CLI contract');
  }
  if (
    (id === 'claude' && value('--effort') !== 'medium') ||
    (id === 'codex' && !args.includes('model_reasoning_effort="medium"'))
  ) {
    throw new Error('Unexpected CLI contract');
  }
}

/** Check what reached the child before producing any events. */
async function main() {
  checkSettings();
  if (args.includes('interactive-wake')) {
    if (
      env.CONTINUE &&
      !args.some(a => ['--continue', '--last', '-c'].includes(a))
    ) {
      throw new Error('Unexpected CLI contract');
    }
    const [input] = await once(process.stdin, 'data');
    process.stdin.pause();
    if (String(input).trim() !== 'nudge') {
      throw new Error('Unexpected CLI contract');
    }
    await target();
    process.stdout.write('received');
    return;
  }
  if (!streaming()) {
    throw new Error('Missing stream flags');
  }
  let prompt;
  if (value('--prompt-file')) {
    prompt = await readFile(value('--prompt-file'), 'utf8');
  } else {
    prompt = await text(process.stdin);
  }
  await respond(prompt);
}
await main();
