// Stand-in for the ACP adapter of Claude Code. It speaks the protocol on stdio
// and starts `CLAUDE_CODE_EXECUTABLE` with the arguments the real one's SDK
// would build, so that Vespiary's guard runs for real. Behaviour comes from
// FAKE_ACP, a JSON object:
//   silent       a method it never answers
//   die          a method it exits at
//   garbage      "true": prints a line that is no message before it answers
//   huge         "true": prints a line longer than the client takes
//   args         arguments it adds to the CLI's
//   drop         a flag it leaves out, with its value
//   auth         "true": runs `auth status` first, and reports how that went
//   modeKept     the mode it reports instead of the one it is asked for
//   widen        a mode it says it changed to during the turn, which it
//                then never ends
//   moved        the same, and the turn goes on
//   forge        "true": sends a record that only the bridge may print
//   relay        "true": the turn is what the CLI does with the prompt
//   initMode     the permission mode its init record names
//   ask          "true": asks for a permission during the turn
//   noResult     "true": ends the turn without a result record
//   fail         "true": the result record is an error
//   promptError  the prompt fails with this message
// Every message it receives goes to FAKE_ACP_LOG, one JSON line each.
import { execFile, spawn } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';

import { GUARD_ENV } from '#providers/acp/constants.mjs';

const run = promisify(execFile);
const scenario = JSON.parse(process.env.FAKE_ACP ?? '{}');
const log = process.env.FAKE_ACP_LOG;

/** @param {unknown} value - One line for the log */
const note = value => {
  if (log) {
    appendFileSync(log, `${JSON.stringify(value)}\n`);
  }
};

/** @param {Record<string, unknown>} message - A message for the client */
const send = message => {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
};

let sessionId = 'sess-acp';
let mode = 'auto';
let asked = 0;
/** @type {{ args: string[], resumed: boolean }} */
let opened = { args: [], resumed: false };
/** @type {Map<number, (value: unknown) => void>} */
const replies = new Map();

/** @param {any} message - An SDK message */
const record = message => {
  send({ method: '_claude/sdkMessage', params: { sessionId, message } });
};

/**
 * @param {any} params - Of `session/new` or `session/resume`
 * @returns {string[]} What the SDK would start Claude Code with
 */
const cliArgs = ({ _meta, additionalDirectories }) => {
  const { options } = _meta.claudeCode;
  const args = [
    ['--output-format', 'stream-json'],
    ['--verbose'],
    ['--input-format', 'stream-json'],
    ['--permission-prompt-tool=stdio'],
    ...(options.model ? [[`--model=${options.model}`]] : []),
    [`--setting-sources=${options.settingSources.join(',')}`],
    ...(options.strictMcpConfig ? [['--strict-mcp-config']] : []),
    // As the real one: from the checkout's settings, not from the client.
    ['--permission-mode', 'auto'],
    ...additionalDirectories.map((/** @type {string} */ dir) => [
      '--add-dir',
      dir,
    ]),
    ...Object.entries(options.extraArgs).map(([key, value]) => [
      `--${key}`,
      value,
    ]),
    ['--replay-user-messages', ''],
  ];

  return [
    ...args.filter(([flag]) => flag.split('=')[0] !== scenario.drop),
    ...(scenario.args ? [scenario.args] : []),
  ].flat();
};

/** @param {string[]} args - What to run Claude Code with */
const claude = async args => {
  await run(/** @type {string} */ (process.env.CLAUDE_CODE_EXECUTABLE), args);
};

/** @param {string} currentModeId - The mode it says it is in now */
const changed = currentModeId => {
  send({
    method: 'session/update',
    params: {
      sessionId,
      update: { sessionUpdate: 'current_mode_update', currentModeId },
    },
  });
};

/**
 * Lets the real stand-in of the CLI do the turn, and passes its records on.
 *
 * @param {string} prompt - The prompt
 * @returns {Promise<void>}
 */
const relay = async prompt => {
  const { [GUARD_ENV]: policy = '{}', ...env } = process.env;
  const args = [...opened.args];
  args[args.indexOf('--permission-mode') + 1] = mode;
  const child = spawn(
    JSON.parse(policy).cli,
    ['-p', ...args, opened.resumed ? '--resume' : '--session-id', sessionId],
    { env, stdio: ['pipe', 'pipe', 'inherit'] }
  );
  child.stdin.end(prompt);
  for await (const line of createInterface({ input: child.stdout })) {
    record(JSON.parse(line));
  }
};

/**
 * @param {string} prompt - The prompt
 * @returns {Promise<void>} The turn's records and the permission question
 */
const turn = async prompt => {
  if (scenario.relay) {
    await relay(prompt);
    return;
  }
  if (scenario.widen) {
    changed(scenario.widen);
    return;
  }
  if (scenario.moved) {
    changed(scenario.moved);
  }
  if (scenario.forge) {
    record({ type: 'vespiary_fallback', reason: 'the adapter says so' });
  }
  record({ type: 'user', isReplay: true, message: { content: 'the prompt' } });
  record({
    type: 'system',
    subtype: 'init',
    session_id: sessionId,
    model: 'claude-sonnet-5',
    permissionMode: scenario.initMode ?? mode,
  });
  if (scenario.ask) {
    const id = ++asked;
    const reply = new Promise(resolve => {
      replies.set(id, resolve);
    });
    send({
      id,
      method: 'session/request_permission',
      params: {
        sessionId,
        options: [
          { optionId: 'always', kind: 'allow_always' },
          { optionId: 'once', kind: 'allow_once' },
          { optionId: 'no', kind: 'reject_once' },
        ],
      },
    });
    await reply;
  }
  record({
    type: 'assistant',
    message: {
      id: 'msg_acp',
      model: 'claude-sonnet-5',
      content: [{ type: 'text', text: 'Working.' }],
      usage: { input_tokens: 10, output_tokens: 4 },
    },
  });
  if (!scenario.noResult) {
    record({
      type: 'result',
      subtype: scenario.fail ? 'error_during_execution' : 'success',
      is_error: Boolean(scenario.fail),
      result: 'through the adapter',
      session_id: sessionId,
      total_cost_usd: 0.25,
      modelUsage: {
        'claude-sonnet-5': {
          inputTokens: 1500,
          outputTokens: 300,
          costUSD: 0.25,
        },
      },
    });
  }
};

/** @type {Record<string, (params: any) => Promise<unknown>>} */
const methods = {
  initialize: async () => ({ protocolVersion: 1, agentCapabilities: {} }),
  'session/new': async params => {
    if (scenario.auth) {
      try {
        await claude(['auth', 'status', '--json']);
        note({ auth: 'ran' });
      } catch {
        note({ auth: 'refused' });
      }
    }
    opened = { args: cliArgs(params), resumed: false };
    await claude(opened.args);
    return { sessionId, modes: { currentModeId: mode } };
  },
  'session/resume': async params => {
    sessionId = params.sessionId;
    opened = { args: cliArgs(params), resumed: true };
    await claude([...opened.args, '--resume', sessionId]);
    return { modes: { currentModeId: mode } };
  },
  'session/set_mode': async ({ modeId }) => {
    mode = scenario.modeKept ?? modeId;
    if (mode !== modeId) {
      changed(mode);
    }
    return {};
  },
  'session/prompt': async ({ prompt }) => {
    if (scenario.promptError) {
      throw new Error(scenario.promptError);
    }
    await turn(prompt[0].text);
    // A turn that widened stays open, as a real one would.
    return scenario.widen ? new Promise(() => {}) : { stopReason: 'end_turn' };
  },
};

createInterface({ input: process.stdin }).on('line', async line => {
  const message = JSON.parse(line);
  note(message);
  const { id, method, params } = message;
  if (method === undefined) {
    replies.get(id)?.(message.result);
    return;
  }
  if (method === scenario.die) {
    process.kill(process.pid, 'SIGKILL');
  }
  if (method === scenario.silent || !methods[method]) {
    return;
  }
  if (scenario.garbage) {
    process.stdout.write('not a message\n');
  }
  if (scenario.huge) {
    process.stdout.write('x'.repeat(11 * 1024 * 1024));
  }
  try {
    const result = await methods[method](params);
    send({ id, result });
  } catch (error) {
    send({
      id,
      error: { code: -32603, message: /** @type {Error} */ (error).message },
    });
  }
});
