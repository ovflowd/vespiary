// Stands where `claude -p` stands in a job's command line: takes the CLI's
// command and the prompt on stdin, runs the turn through the ACP adapter and
// prints the records the CLI would print, and one of its own when the CLI runs
// instead. It lives in the job's process tree, so the wrapper's timeouts,
// cancel and restart pickup stay as they are.

import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempDisposable, open, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve as absolute } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import { which } from '#cli/system.mjs';
import { unavailable } from '#core/errors.mjs';
import { shellJoin } from '#core/shell.mjs';
import { NO_DEBUG_SIGNAL } from '#executor/debug-signal.mjs';

import { createAcpClient } from './client.mjs';
import {
  FALLBACK_MAX,
  FALLBACK_RECORD,
  GUARD_ENV,
  LEAVE_TIMEOUT_MS,
  START_TIMEOUT_MS,
} from './constants.mjs';
import { claudeSession } from './flags.mjs';
import { createTurn, openSession, runTurn } from './session.mjs';

/** @import { ChildProcess } from 'node:child_process' */
/** @import { Session } from './flags.mjs' */
/** @typedef {{ command: string, args: string[], env: NodeJS.ProcessEnv }} Cli */
/** @typedef {{ child: ChildProcess, gone: Promise<unknown> }} Adapter */

/** The adapter's own variables, which the job's environment must not set. */
const ADAPTER_ENV = [
  'CLAUDE_AGENT_ACP_PROTOCOL',
  'CLAUDE_AGENT_LOGS',
  'CLAUDE_MODEL_CONFIG',
];

const GUARD = join(import.meta.dirname, 'cli-guard.mjs');

/** @param {Record<string, unknown>} record - One line of the job's output */
const print = record => {
  process.stdout.write(`${JSON.stringify(record)}\n`);
};

/**
 * @template T
 * @param {Promise<T>} promise - What is waited for
 * @param {number} ms - How long
 * @param {string} what - What it is, for the error
 * @returns {Promise<T>} Its value
 * @throws {VespiaryError} E_UNAVAILABLE, when it takes longer
 */
const within = async (promise, ms, what) => {
  const timer = new AbortController();
  /** @returns {Promise<never>} Fails once the time is up */
  const late = async () => {
    await sleep(ms, undefined, { signal: timer.signal });
    throw unavailable(`${what} took longer than ${ms} ms`);
  };

  try {
    const value = await Promise.race([promise, late()]);

    return value;
  } finally {
    timer.abort();
  }
};

/**
 * @param {Promise<unknown>} gone - Resolves once the adapter is gone
 * @returns {Promise<boolean>} Whether it left in time
 */
const left = async gone => {
  try {
    await within(gone, LEAVE_TIMEOUT_MS, 'leaving');

    return true;
  } catch {
    return false;
  }
};

/**
 * Closes the adapter's input, and stops it if it stays.
 *
 * @param {Adapter} adapter - The adapter
 * @returns {Promise<void>}
 */
const leave = async ({ child, gone }) => {
  child.stdin?.end();
  for (const signal of /** @type {const} */ (['SIGTERM', 'SIGKILL'])) {
    const done = await left(gone);
    if (done) {
      return;
    }
    child.kill(signal);
  }
  // Something it started may hold its output open.
  child.stdout?.destroy();
  await gone;
};

/**
 * Runs the CLI's own command with the prompt, as if there were no adapter.
 *
 * @param {Cli} cli - The command
 * @param {string} prompt - The prompt, already read from stdin
 * @param {string} dir - The bridge's own folder
 * @returns {Promise<number>} Its exit code
 */
const runCli = async ({ command, args, env }, prompt, dir) => {
  const file = join(dir, 'prompt');
  await writeFile(file, prompt, { mode: 0o600 });
  await using handle = await open(file, 'r');
  const child = spawn(command, args, {
    env,
    stdio: [handle.fd, 'inherit', 'inherit'],
  });
  /** @param {NodeJS.Signals} signal - One the bridge got */
  const forward = signal => {
    child.kill(signal);
  };
  process.on('SIGTERM', forward);
  process.on('SIGINT', forward);

  try {
    const [code] = await once(child, 'exit');

    return code ?? 1;
  } finally {
    process.off('SIGTERM', forward);
    process.off('SIGINT', forward);
  }
};

/**
 * Starts the adapter with a guard of its own as Claude Code.
 *
 * @param {string} entry - Its entry point
 * @param {Cli} cli - The CLI it may start
 * @param {{ session: Session, dir: string }} run - What the run may have, and
 * the bridge's own folder
 * @returns {Promise<Adapter>} The adapter
 */
const startAdapter = async (entry, { command, env }, { session, dir }) => {
  const found = await which(command, env);
  if (!found || !process.execve) {
    throw unavailable(`cannot guard ${command} on this machine`);
  }

  const guard = join(dir, 'claude');
  const node = [
    process.execPath,
    NO_DEBUG_SIGNAL,
    '--disable-warning=ExperimentalWarning',
    GUARD,
  ];
  await writeFile(guard, `#!/bin/sh\nexec ${shellJoin(node)} "$@"\n`, {
    mode: 0o700,
  });
  const policy = {
    cli: absolute(found),
    mode: session.mode,
    settings: session.settings,
    mcpConfig: session.mcpConfig,
    addDirs: session.addDirs,
    nodeOptions: env.NODE_OPTIONS,
    report: join(dir, 'refused'),
  };
  /** @type {NodeJS.ProcessEnv} */
  const ownEnv = {
    ...env,
    CLAUDE_CODE_EXECUTABLE: guard,
    [GUARD_ENV]: JSON.stringify(policy),
  };
  for (const name of ADAPTER_ENV) {
    delete ownEnv[name];
  }

  const child = spawn(process.execPath, [NO_DEBUG_SIGNAL, entry], {
    env: ownEnv,
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const gone = new Promise(resolve => {
    child.once('close', resolve);
  });
  // `close` follows, and the client sees the output end.
  child.on('error', () => {});

  return { child, gone };
};

/** @returns {Promise<string>} All of stdin */
const readPrompt = async () => {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(chunk);
  }

  return Buffer.concat(chunks).toString('utf8');
};

/**
 * Runs the turn through the adapter, or says why it cannot. Nothing of the
 * prompt has reached the adapter when it says so.
 *
 * @param {object} run - The run
 * @param {string} run.entry - The adapter's entry point
 * @param {Cli} run.cli - The CLI's command
 * @param {string} run.prompt - The prompt
 * @param {string} run.dir - The bridge's own folder
 * @param {number} run.startTimeoutMs - How long a session may take
 * @returns {Promise<{ code: number } | { reason: string }>} The exit code of
 * the turn, or why the CLI runs instead
 */
const attempt = async ({ entry, cli, prompt, dir, startTimeoutMs }) => {
  const mapped = claudeSession(cli.args);
  if ('unmapped' in mapped) {
    return { reason: `it has no form for ${mapped.unmapped}` };
  }

  const { session } = mapped;
  const turn = createTurn(session, print);
  /** @type {Adapter | undefined} */
  let adapter;
  /** @type {ReturnType<typeof createAcpClient>} */
  let client;
  try {
    adapter = await startAdapter(entry, cli, { session, dir });
    const { stdin, stdout } = adapter.child;
    client = createAcpClient({
      input: /** @type {NonNullable<typeof stdin>} */ (stdin),
      output: /** @type {NonNullable<typeof stdout>} */ (stdout),
      onNotification: turn.onNotification,
      onRequest: turn.onRequest,
    });
    turn.sessionId = await within(
      openSession(client, session, turn),
      startTimeoutMs,
      'starting a session'
    );
  } catch (error) {
    if (adapter) {
      await leave(adapter);
    }
    const refused = await readFile(join(dir, 'refused'), 'utf8').catch(
      () => null
    );

    return { reason: refused ?? /** @type {Error} */ (error).message };
  }

  const code = await runTurn(client, turn, { prompt, print });
  await leave(adapter);

  return { code };
};

/**
 * Runs one turn of a job's CLI command through the adapter. The command runs
 * as it is instead when the adapter cannot take the run: before the prompt is
 * sent, never after.
 *
 * @param {object} options - The run
 * @param {string} options.adapter - The adapter's entry point
 * @param {string} options.command - The CLI
 * @param {string[]} options.args - Its arguments
 * @param {NodeJS.ProcessEnv} [options.env] - The job's environment
 * @param {number} [options.startTimeoutMs] - How long a session may take
 * @returns {Promise<number>} The exit code
 */
export const runBridge = async ({
  adapter,
  command,
  args,
  env = process.env,
  startTimeoutMs = START_TIMEOUT_MS,
}) => {
  const prompt = await readPrompt();
  await using folder = await mkdtempDisposable(
    join(env.TMPDIR ?? tmpdir(), 'vsp-acp-')
  );
  const cli = { command, args, env };
  const outcome = await attempt({
    entry: adapter,
    cli,
    prompt,
    dir: folder.path,
    startTimeoutMs,
  });
  if ('code' in outcome) {
    return outcome.code;
  }

  print({
    type: FALLBACK_RECORD,
    reason: outcome.reason.slice(0, FALLBACK_MAX),
  });
  process.stderr.write(
    `[vespiary] Running the CLI instead of the ACP adapter: ${outcome.reason}\n`
  );
  const code = await runCli(cli, prompt, folder.path);

  return code;
};
