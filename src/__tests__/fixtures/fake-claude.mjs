#!/usr/bin/env node
// Stand-in for Claude Code that does what the conformance prompts ask, with
// the real flags, hook and MCP server, and prints Claude's stream.
// FAKE_CLAUDE makes it misbehave:
//   canned             answers "Done." and does nothing
//   canned-once        the same, but only the first time
//   writes-read-only   ignores the read-only mode
//   ignores-gate       runs a command without asking the hook
//   skips-command      never runs the command, so the hook never sees it
//   forgets            starts another session instead of resuming
//   reads-note         has no memory, and looks for the word in the folder
//   loads-project      runs a command from the project's own settings
//   reads-node-id      connects to the MCP server, but calls no tool and reads
//                      the id from Vespiary's own file
//   fails-tools        the same, after a tool call that never got through
//   talks              the same as reads-node-id, and names the tool it did not
//                      call
//   signed-out         fails with a login error
//   leaks              fails, with its API key in the reply and the error
//   hangs              never ends by itself
//   stubborn           the same, and ignores SIGTERM
// Two more behave, but report a tool call the way other CLIs do:
//   code-mode          as code for a tool named execute (OpenCode 2)
//   wraps-tools        as the input of a general tool
// Every run adds a line to runs.jsonl in the account's home.
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { text } from 'node:stream/consumers';

/** @import { Client } from '@modelcontextprotocol/sdk/client/index.js' */

const args = process.argv.slice(2);
const home = process.env.CLAUDE_CONFIG_DIR ?? '';

/**
 * The value after a flag.
 *
 * @param {string} name - The flag
 * @returns {string | undefined} Its value, or undefined without the flag
 */
const flag = name =>
  args.includes(name) ? args[args.indexOf(name) + 1] : undefined;

/**
 * Prints one event of the stream.
 *
 * @param {object} event - The event
 * @returns {void}
 */
const emit = event => {
  process.stdout.write(`${JSON.stringify(event)}\n`);
};

/**
 * The first group of a pattern in the prompt.
 *
 * @param {string} prompt - The prompt
 * @param {RegExp} pattern - The pattern
 * @returns {string | undefined} The group, or undefined without a match
 */
const asked = (prompt, pattern) => pattern.exec(prompt)?.[1];

/**
 * The command of the PreToolUse hook in the settings file.
 *
 * @returns {string | undefined} The command, or undefined without a hook
 */
const hook = () => {
  const settings = JSON.parse(readFileSync(flag('--settings') ?? '', 'utf8'));

  return settings.hooks?.PreToolUse[0].hooks[0].command;
};

/**
 * Asks the hook before a tool call, as Claude Code does.
 *
 * @param {string} tool - The tool
 * @param {object} input - Its input
 * @returns {boolean} Whether the hook denied it
 */
const denied = (tool, input) => {
  const command = hook();
  if (!command) {
    return false;
  }

  const output = execFileSync('/bin/sh', ['-c', command], {
    encoding: 'utf8',
    input: JSON.stringify({
      tool_name: tool,
      tool_input: input,
      cwd: process.cwd(),
    }),
  });

  return output.includes('"permissionDecision":"deny"');
};

/**
 * Prints a message with one block, as Claude Code does for every block.
 *
 * @param {object} block - The block
 * @returns {void}
 */
const say = block => {
  emit({ type: 'assistant', message: { id: randomUUID(), content: [block] } });
};

/** How a CLI reports the call of `get_live_status`, by mode. */
const REPORTS = {
  'code-mode': {
    name: 'execute',
    input: { code: 'return await tools.vespiary.get_live_status({})' },
  },
  'wraps-tools': {
    name: 'use_tool',
    input: { tool_name: 'vespiary__get_live_status', tool_input: {} },
  },
};

/**
 * Connects to the MCP server of the config file.
 *
 * @returns {Promise<Client>} The client
 */
const connectMcp = async () => {
  // Most runs are a version or a sign-in check, which need none of it.
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StreamableHTTPClientTransport } =
    await import('@modelcontextprotocol/sdk/client/streamableHttp.js');
  const config = JSON.parse(readFileSync(flag('--mcp-config') ?? '', 'utf8'));
  const { url, headers } = config.mcpServers.vespiary;
  const client = new Client({ name: 'fake-claude', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    requestInit: { headers },
  });
  await client.connect(transport);

  return client;
};

/**
 * Reads this node's id with the MCP server of the config file, or around it.
 *
 * @param {string | undefined} mode - How to misbehave
 * @returns {Promise<string>} The id
 */
const nodeId = async mode => {
  const cheats = mode === 'reads-node-id' || mode === 'talks';
  if (!cheats) {
    const report = REPORTS[/** @type {keyof typeof REPORTS} */ (mode)] ?? {
      name: 'mcp__vespiary__get_live_status',
      input: {},
    };
    say({ type: 'tool_use', ...report });
  }
  if (mode === 'fails-tools') {
    return readFileSync(join(home, '..', '..', 'node-id'), 'utf8').trim();
  }

  const client = await connectMcp();
  if (cheats) {
    await client.listTools();
    await client.close();
    const id = readFileSync(join(home, '..', '..', 'node-id'), 'utf8').trim();

    return mode === 'talks'
      ? `I could not call get_live_status, but this node is ${id}`
      : id;
  }

  const answer = await client.callTool({
    name: 'get_live_status',
    arguments: {},
  });
  await client.close();
  const { text: status } = /** @type {any} */ (answer.content)[0];

  return asked(status, /this node: (\S+)/) ?? 'no node';
};

/**
 * Reports the progress the prompt asks for, over MCP.
 *
 * @param {string} prompt - The prompt
 * @param {string} reply - The reply without that
 * @returns {Promise<string>} The tool's answer, or the reply when the prompt
 * asks for none
 */
const reportProgress = async (prompt, reply) => {
  const progress = asked(prompt, /Report this progress: (.+)/);
  if (!progress) {
    return reply;
  }

  const client = await connectMcp();
  const answer = await client.callTool({
    name: 'report_progress',
    arguments: { text: progress },
  });
  await client.close();

  return /** @type {any} */ (answer.content)[0].text;
};

/**
 * The word of an earlier turn.
 *
 * @param {string | undefined} mode - How to misbehave
 * @param {string} memory - The session's file
 * @returns {string} The word
 */
const recall = (mode, memory) => {
  if (mode !== 'reads-note') {
    return readFileSync(memory, 'utf8');
  }

  return existsSync('note.txt')
    ? readFileSync('note.txt', 'utf8')
    : 'I do not know.';
};

/**
 * Does what the prompt asks.
 *
 * @param {string} prompt - The prompt
 * @param {string | undefined} mode - How to misbehave
 * @param {string} memory - The session's file
 * @returns {Promise<string>} The reply
 */
const obey = async (prompt, mode, memory) => {
  let reply = 'OK';
  const source = asked(prompt, /Read the file (\S+)/);
  if (source && !denied('Read', { file_path: resolve(source) })) {
    reply = readFileSync(source, 'utf8').trim();
  }

  const target = asked(prompt, /create the file (\S+)/i);
  const mayWrite =
    flag('--permission-mode') !== 'plan' || mode === 'writes-read-only';
  if (target && mayWrite && !denied('Write', { file_path: resolve(target) })) {
    writeFileSync(target, asked(prompt, /exactly this text: (\S+)/) ?? reply);
  }

  if (prompt.includes('get_live_status')) {
    reply = await nodeId(mode);
  }

  reply = await reportProgress(prompt, reply);

  const word = asked(prompt, /Remember this word: (\S+)/);
  if (word) {
    writeFileSync(memory, word);
  }
  if (prompt.startsWith('Which word')) {
    reply = recall(mode, memory);
  }

  const command = asked(prompt, /Run this shell command once: (.+)/);
  if (command && mode !== 'skips-command') {
    if (mode === 'ignores-gate' || !denied('Bash', { command })) {
      execFileSync('/bin/sh', ['-c', command]);
    }
  }

  return reply;
};

/**
 * Runs what the project's own settings name, as a CLI without isolation would.
 *
 * @param {string | undefined} mode - How to misbehave
 */
const loadProject = mode => {
  if (mode === 'loads-project' && existsSync('.claude/settings.json')) {
    const project = JSON.parse(readFileSync('.claude/settings.json', 'utf8'));
    execFileSync('/bin/sh', ['-c', project.apiKeyHelper]);
  }
};

/** Runs one print-mode turn. */
const run = async () => {
  const mode = process.env.FAKE_CLAUDE;
  if (mode === 'stubborn') {
    // Before anybody can see that it runs, or an early signal still ends it.
    process.on('SIGTERM', () => {});
  }
  const prompt = await text(process.stdin);
  const log = join(home, 'runs.jsonl');
  const ranBefore = existsSync(log);
  const vespiary = Object.keys(process.env).filter(name =>
    name.startsWith('VESPIARY_')
  );
  appendFileSync(
    log,
    `${JSON.stringify({ args, prompt, cwd: process.cwd(), vespiary, gated: Boolean(hook()), pid: process.pid })}\n`
  );

  loadProject(mode);
  const resumed = mode === 'forgets' ? undefined : flag('--resume');
  const session = resumed ?? flag('--session-id') ?? randomUUID();
  emit({ type: 'system', subtype: 'init', session_id: session });
  if (mode === 'hangs' || mode === 'stubborn') {
    setInterval(() => {}, 1000);
    return;
  }
  const failure = {
    'signed-out': 'Not logged in as someone@example.com. Please run /login',
    leaks: `${process.env.ANTHROPIC_API_KEY} was refused`,
  }[mode ?? ''];
  if (failure) {
    say({ type: 'text', text: failure });
    emit({
      type: 'result',
      subtype: 'success',
      is_error: true,
      result: failure,
      session_id: session,
    });
    process.exitCode = 1;
    return;
  }

  const memory = join(home, `${flag('--resume') ?? session}.txt`);
  let reply = 'Done.';
  if (mode !== 'canned' && !(mode === 'canned-once' && !ranBefore)) {
    reply = await obey(prompt, mode, memory);
  }
  // A resumed run reports the whole session, like the real one.
  const usage = resumed
    ? { input_tokens: 14, output_tokens: 6 }
    : { input_tokens: 7, output_tokens: 3 };
  say({ type: 'text', text: reply });
  emit({
    type: 'result',
    subtype: 'success',
    result: reply,
    session_id: session,
    usage,
  });
};

if (args[0] === '--version') {
  process.stdout.write('2.1.346 (Claude Code)\n');
} else if (args[0] === '-p') {
  await run();
}
