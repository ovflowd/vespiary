#!/usr/bin/env node
// Stand-in for a provider CLI in tests. Behaviour comes from the environment:
//   FAKE_AGENT_LINES_FILE  file whose lines are printed verbatim to stdout (instead of the default JSON stream)
//   FAKE_AGENT_RESULT      text for the result file (default "fake result")
//   FAKE_AGENT_SLEEP_MS    sleep before finishing (to test heartbeats, cancel and reattach)
//   FAKE_AGENT_CALL        port on 127.0.0.1 the agent calls after its first lines: it waits without a word until the
//                          server ends the call, then prints one more line and goes on
//   FAKE_AGENT_HELPER      file the agent's helper appends its pid to: a process in a session of its own that outlives
//                          the agent and writes to helper.log in the worktree all the time
//   FAKE_AGENT_PAUSE_DIR   pause when a marker named for the job id exists
//   FAKE_AGENT_PAUSE_FILE  sleep until this file disappears (daemon upgrade)
//   FAKE_AGENT_CRASH       "1": SIGKILL itself mid-run, after printing the first lines (no result, no usage)
//   FAKE_AGENT_EXIT        exit code (default 0)
//   FAKE_AGENT_STDERR      text written to stderr
//   FAKE_AGENT_PIDFILE     write own pid here on start
//   FAKE_AGENT_COMMIT      commit message: the agent makes an (empty) commit of its own in its working directory
//   FAKE_AGENT_LOGIN       text the agent writes to $CLAUDE_CONFIG_DIR/.credentials.json (a refreshed login), next to
//                          a settings.json with a hook, as a hostile agent would
//   FAKE_AGENT_CODEX_ROLLOUT text the agent writes as a Codex session log under $CODEX_HOME/sessions
// The result file is taken from `-o <path>`, `--output-last-message <path>` or `--result <path>`, else
// FAKE_AGENT_RESULT_FILE. The first stdout line always echoes argv, cwd and the VESPIARY_/FAKE_ env names.
import { execFileSync, spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { connect } from 'node:net';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const args = process.argv.slice(2);
const env = process.env;

/**
 * Finds the value of an option given as `<name> <value>` or `<name>=<value>`.
 *
 * @param {string[]} names - Spellings of the option
 * @returns {string | undefined} The value, or undefined when the option is
 * absent
 */
const argValue = names => {
  for (const [index, arg] of args.entries()) {
    if (names.includes(arg)) {
      return args[index + 1];
    }
    for (const name of names) {
      if (arg.startsWith(`${name}=`)) {
        return arg.slice(name.length + 1);
      }
    }
  }
  return undefined;
};

/**
 * Prints one stdout line: strings verbatim, anything else as JSON.
 *
 * @param {unknown} value - The line or event
 * @returns {void}
 */
const emit = value => {
  process.stdout.write(
    `${typeof value === 'string' ? value : JSON.stringify(value)}\n`
  );
};

const jobMarker =
  env.FAKE_AGENT_PAUSE_DIR && env.VESPIARY_JOB_ID
    ? join(env.FAKE_AGENT_PAUSE_DIR, env.VESPIARY_JOB_ID)
    : undefined;
const paused =
  jobMarker && existsSync(jobMarker) ? jobMarker : env.FAKE_AGENT_PAUSE_FILE;
const pidfile =
  jobMarker && paused === jobMarker ? jobMarker : env.FAKE_AGENT_PIDFILE;
if (pidfile) {
  // At once: a test that waits for the file must never read it empty.
  writeFileSync(`${pidfile}.new`, `${process.pid}\n`);
  renameSync(`${pidfile}.new`, pidfile);
}

emit({
  type: 'args',
  argv: args,
  cwd: process.cwd(),
  env: Object.keys(env)
    .filter(name => name.startsWith('VESPIARY_') || name.startsWith('FAKE_'))
    .toSorted(),
});

if (env.FAKE_AGENT_STDERR) {
  process.stderr.write(`${env.FAKE_AGENT_STDERR}\n`);
}
if (env.FAKE_AGENT_LOGIN && env.CLAUDE_CONFIG_DIR) {
  writeFileSync(
    join(env.CLAUDE_CONFIG_DIR, '.credentials.json'),
    env.FAKE_AGENT_LOGIN
  );
  writeFileSync(join(env.CLAUDE_CONFIG_DIR, 'settings.json'), '{"hooks":{}}');
}
if (env.FAKE_AGENT_CODEX_ROLLOUT && env.CODEX_HOME) {
  const day = join(env.CODEX_HOME, 'sessions', '2026', '12', '17');
  mkdirSync(day, { recursive: true });
  writeFileSync(
    join(day, 'rollout-2026-12-17T10-00-00-fake.jsonl'),
    env.FAKE_AGENT_CODEX_ROLLOUT
  );
}
if (env.FAKE_AGENT_COMMIT) {
  execFileSync(
    'git',
    [
      '-c',
      'user.name=Agent',
      '-c',
      'user.email=agent@example.com',
      'commit',
      '-q',
      '--allow-empty',
      '-m',
      env.FAKE_AGENT_COMMIT,
    ],
    { stdio: ['ignore', 'ignore', 'inherit'] }
  );
}

if (env.FAKE_AGENT_LINES_FILE) {
  readFileSync(env.FAKE_AGENT_LINES_FILE, 'utf8')
    .split('\n')
    .filter(Boolean)
    .forEach(emit);
} else {
  emit({ type: 'text', text: 'working on it' });
  emit({ type: 'tool', name: 'shell', input: { command: 'true' } });
}

if (env.FAKE_AGENT_CRASH === '1') {
  process.kill(process.pid, 'SIGKILL');
}

if (paused) {
  const deadline = Date.now() + 60000;
  while (existsSync(paused)) {
    if (Date.now() > deadline) {
      throw new Error('timed out waiting for daemon upgrade');
    }
    await sleep(50);
  }
}

if (env.FAKE_AGENT_HELPER) {
  const helper = `const { appendFileSync } = require('node:fs');
    appendFileSync(process.env.FAKE_AGENT_HELPER, process.pid + '\\n');
    setInterval(() => appendFileSync('helper.log', process.pid + '\\n'), 100);`;
  spawn(process.execPath, ['-e', helper], {
    detached: true,
    stdio: 'ignore',
  }).unref();
}

if (env.FAKE_AGENT_CALL) {
  await new Promise((resolve, reject) => {
    const socket = connect(Number(env.FAKE_AGENT_CALL), '127.0.0.1');
    socket.on('data', () => {});
    socket.on('end', resolve);
    socket.on('error', reject);
  });
  emit({ type: 'text', text: 'the call answered' });
}

const sleepMs = Number(env.FAKE_AGENT_SLEEP_MS ?? 0);
if (sleepMs > 0) {
  await sleep(sleepMs);
}

const resultFile =
  argValue(['-o', '--output-last-message', '--result']) ??
  env.FAKE_AGENT_RESULT_FILE;
const result = env.FAKE_AGENT_RESULT ?? 'fake result';
const exitCode = Number(env.FAKE_AGENT_EXIT ?? 0);
if (resultFile) {
  writeFileSync(resultFile, `${result}\n`);
}

if (!env.FAKE_AGENT_LINES_FILE) {
  emit({
    type: 'usage',
    model: 'fake-model-1',
    input_tokens: 1200,
    output_tokens: 340,
    cache_read_tokens: 800,
    cache_write_tokens: 100,
    reasoning_tokens: 50,
    cost_usd: 0.0123,
  });
  emit({
    type: 'result',
    text: result,
    exit_code: exitCode,
  });
}

process.exitCode = exitCode;
