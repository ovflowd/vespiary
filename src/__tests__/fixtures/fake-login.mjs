#!/usr/bin/env node
// Stand-in for a provider CLI's sign-in in tests. A sign-in gets a minimal
// environment, so the behaviour comes from `fake-login.json` in the account
// home ($CLAUDE_CONFIG_DIR, $CODEX_HOME, $GROK_HOME or $COPILOT_HOME):
//   { "mode": "ok" | "fail" | "hang" | "refuse", "code": "<the code to paste>",
//     "autoApproveMs": <the device flow approves itself after this long>,
//     "delayMs": <the paste flow waits this long before it prints anything>,
//     "holdPrompt": <the paste flow prints its link, then its prompt only
//                    once `show-prompt` appears in the home> }
// Commands, shaped like the real CLIs' output:
//   --version                       prints a version
//   auth status | login status      exit 0 when the home holds a login
//   login --device-auth             Codex's device flow; finishes once `approved` appears in the home
//   login --device-code             Copilot's device flow
//   auth login [--claudeai]         Claude Code's paste flow; reads the code from stdin
//   setup-token                     the paste flow, then prints a long-lived token
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';

const args = process.argv.slice(2);
const env = process.env;
const home =
  env.CLAUDE_CONFIG_DIR ??
  env.CODEX_HOME ??
  env.GROK_HOME ??
  env.COPILOT_HOME ??
  '.';
const configFile = join(home, 'fake-login.json');
const config = existsSync(configFile)
  ? JSON.parse(readFileSync(configFile, 'utf8'))
  : {};
const mode = config.mode ?? 'ok';
const expectedCode = config.code ?? 'good-code#state';
const blue = (/** @type {string} */ text) => `\u001b[94m${text}\u001b[0m`;

/**
 * Prints text to stdout as is.
 *
 * @param {string} text - The text
 * @returns {void}
 */
const print = text => {
  process.stdout.write(text);
};

/**
 * Waits for ever, as a CLI nobody answers would.
 *
 * @returns {Promise<never>}
 */
const hang = async () => {
  for (;;) {
    await sleep(60_000);
  }
};

/**
 * Codex's `login --device-auth`.
 *
 * @returns {Promise<number>} The exit code
 */
const deviceFlow = async () => {
  if (mode === 'refuse') {
    print('Error: device code request failed with status 404 Not Found\n');

    return 1;
  }

  print(
    'Follow these steps to sign in with ChatGPT using device code authorization:\n\n' +
      '1. Open this link in your browser and sign in to your account\n' +
      `   ${blue('https://auth.openai.com/codex/device')}\n\n` +
      'Not this one: https://evil.example/codex/device\n\n' +
      '2. Enter this one-time code \u001b[90m(expires in 15 minutes)\u001b[0m\n' +
      `   ${blue('ABCD-12345')}\n\n` +
      'Continue only if you started this login in Codex.\n'
  );

  if (mode === 'fail') {
    return 3;
  }

  if (mode === 'hang') {
    await hang();
  }

  const approveAt = Date.now() + (config.autoApproveMs ?? Infinity);

  while (!existsSync(join(home, 'approved')) && Date.now() < approveAt) {
    await sleep(50);
  }

  writeFileSync(join(home, 'auth.json'), '{"tokens":{}}\n', { mode: 0o600 });
  print('Successfully logged in\n');

  return 0;
};

/**
 * Simulates Copilot 1.0.128 with no credential store or terminal.
 *
 * @returns {Promise<number>} The exit code
 */
const copilotDeviceFlow = async () => {
  const settings = JSON.parse(
    readFileSync(join(home, 'settings.json'), 'utf8')
  );
  if (env.HOME !== env.COPILOT_HOME || settings.storeTokenPlaintext !== true) {
    return 1;
  }

  print(
    'To authenticate, visit https://github.com/login/device and enter code WXYZ-1234\n' +
      'Waiting for authorization...\n'
  );

  while (!existsSync(join(home, 'approved'))) {
    await sleep(50);
  }

  const state = {
    loggedInUsers: [{ host: 'https://github.com', login: 'octocat' }],
    authTokens:
      mode === 'fail'
        ? {}
        : {
            'https://github.com:octocat:github': { token: 'gho_fake' },
          },
  };
  writeFileSync(
    join(home, 'config.json'),
    `// User settings belong in settings.json.\n// This file is managed automatically.\n${JSON.stringify(state)}`,
    { mode: 0o600 }
  );
  print('Signed in successfully as octocat.\n');

  return 0;
};

/**
 * Reads one line from stdin.
 *
 * @returns {Promise<string>} The line
 */
const readLine = async () => {
  const lines = createInterface({ input: process.stdin });

  for await (const line of lines) {
    lines.close();

    return line.trim();
  }

  return '';
};

/**
 * Claude Code's `auth login` and `setup-token`: a link, then a pasted code.
 *
 * @param {boolean} token - Whether to print a token instead of saving a login
 * @returns {Promise<number>} The exit code
 */
const pasteFlow = async token => {
  await sleep(config.delayMs ?? 0);
  print(
    "Browser didn't open? Use the URL below to sign in\n\n" +
      `${blue('https://claude.com/cai/oauth/authorize?code=true&client_id=abc&state=xyz')}\n\n`
  );

  while (config.holdPrompt && !existsSync(join(home, 'show-prompt'))) {
    await sleep(50);
  }

  print('Paste code here if prompted > ');

  if (mode === 'hang') {
    await hang();
  }

  const code = await readLine();

  if (code !== expectedCode) {
    print('\nOAuth error: Invalid code\n');

    return 1;
  }

  if (token) {
    print(
      '\n✓ Long-lived authentication token created\n' +
        'Your OAuth token (valid for 1 year):\n\n' +
        'sk-ant-oat01-FAKEtokenFAKEtokenFAKEtoken_-0123\n\n' +
        "Store this token securely. You won't be able to see it again.\n"
    );

    return 0;
  }

  writeFileSync(join(home, '.credentials.json'), '{"claudeAiOauth":{}}\n', {
    mode: 0o600,
  });
  print('\nLogin successful.\n');

  return 0;
};

/**
 * Whether the home holds a login, for the status commands.
 *
 * @returns {number} The exit code
 */
const status = () =>
  existsSync(join(home, '.credentials.json')) ||
  existsSync(join(home, 'auth.json'))
    ? 0
    : 1;

/**
 * Runs the command the arguments name.
 *
 * @returns {Promise<number>} The exit code
 */
const main = async () => {
  const command = args.join(' ');

  if (command === '--version') {
    print('fake-login 1.2.3\n');

    return 0;
  }

  if (command === 'auth status' || command === 'login status') {
    return status();
  }

  if (command === 'login --device-auth') {
    return deviceFlow();
  }

  if (command === 'login --device-code') {
    return copilotDeviceFlow();
  }

  if (command.startsWith('auth login')) {
    return pasteFlow(false);
  }

  if (command === 'setup-token') {
    return pasteFlow(true);
  }

  print(`fake-login: unknown command ${command}\n`);

  return 2;
};

process.exitCode = await main();
