#!/usr/bin/env node
// Stand-in for the `codex` CLI (0.177.4 to 0.178.0) in tests, for the commands Vespiary's Codex runners use.
// It parses its argv as strictly as Codex's own (clap) and refuses anything else with exit 2, so a test fails
// when Vespiary passes a flag Codex would refuse. CODEX_HOME is required, as for the real units.
//   codex [-c k=v]... app-server --remote-control --listen unix://   binds the control socket (a plain file
//                                                                    here) until SIGINT or SIGTERM; prints nothing
//   codex [-c k=v]... remote-control --no-daemon --json              prints its status JSON, runs until SIGINT
//   codex remote-control pair --json                                 needs the control socket; prints the codes
//   codex login --device-auth                                        prints a device code, then signs in
//   codex login status                                               exit 0 when signed in
//   codex logout                                                     removes the login
// Both servers need $CODEX_HOME/auth.json, as remote control needs a ChatGPT login. The environment:
//   FAKE_CODEX_LOGIN_MS    how long the sign-in waits before it succeeds (default 200)
//   FAKE_CODEX_LOGIN_FAIL  when set, the sign-in fails as an expired device code does
//   FAKE_CODEX_ARGV        file the argv and the names of VESPIARY_* variables are written to
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const home = process.env.CODEX_HOME;
const socket = home
  ? join(home, 'app-server-control', 'app-server-control.sock')
  : '';
const auth = home ? join(home, 'auth.json') : '';

/**
 * Exits like clap does on a usage error.
 *
 * @param {string} message - What is wrong
 * @returns {never}
 */
const usage = message => {
  process.stderr.write(`error: ${message}\n`);
  process.exit(2);
};

/**
 * Exits like Codex does on a runtime error.
 *
 * @param {string} message - What failed
 * @returns {never}
 */
const fail = message => {
  process.stderr.write(`Error: ${message}\n`);
  process.exit(1);
};

/**
 * Drops the root `-c key=value` overrides.
 *
 * @param {string[]} args - The argv
 * @returns {string[]} The rest
 */
const withoutOverrides = args => {
  const rest = [];

  for (let at = 0; at < args.length; at++) {
    if (args[at] === '-c') {
      if (!/^[\w.]+=/.test(args[at + 1] ?? '')) {
        usage("invalid value for '-c <key=value>'");
      }

      at++;
    } else {
      rest.push(String(args[at]));
    }
  }

  return rest;
};

/**
 * Runs until a signal, then calls `done`.
 *
 * @param {string[]} signals - The signals that stop it
 * @param {() => void} done - What to do before exiting
 * @returns {Promise<void>}
 */
const serve = async (signals, done) => {
  for (const signal of signals) {
    process.on(signal, () => {
      done();
      process.exit(0);
    });
  }

  for (;;) {
    await sleep(60_000);
  }
};

/**
 * The servers need a ChatGPT login in CODEX_HOME.
 *
 * @returns {void}
 */
const needLogin = () => {
  if (!existsSync(auth)) {
    fail(
      'remote control requires ChatGPT authentication; API key auth is not supported'
    );
  }
};

/**
 * `codex app-server --remote-control --listen unix://`.
 *
 * @param {string[]} args - Its flags
 * @returns {Promise<void>}
 */
const appServer = async args => {
  if (args.join(' ') !== '--remote-control --listen unix://') {
    usage(`unexpected app-server arguments: ${args.join(' ')}`);
  }

  needLogin();
  mkdirSync(join(String(home), 'app-server-control'), { recursive: true });
  writeFileSync(socket, '');
  await serve(['SIGINT', 'SIGTERM'], () => rmSync(socket, { force: true }));
};

/**
 * `codex remote-control ...`.
 *
 * @param {string[]} args - Its flags and subcommand
 * @returns {Promise<void>}
 */
const remoteControl = async args => {
  const flags = new Set(args.filter(arg => arg.startsWith('--')));
  const sub = args.find(arg => !arg.startsWith('--'));

  for (const flag of flags) {
    if (!['--json', '--no-daemon'].includes(flag)) {
      usage(`unexpected argument '${flag}' found`);
    }
  }

  if (sub && flags.has('--no-daemon')) {
    usage('`--no-daemon` cannot be used with a remote-control subcommand');
  }

  if (sub === 'pair') {
    if (!existsSync(socket)) {
      fail('failed to connect to the app-server control socket');
    }

    process.stdout.write(
      `${JSON.stringify({
        pairingCode: 'qr-payload-never-shown',
        manualPairingCode: 'ABCD-EFGH',
        environmentId: 'env_fake',
        expiresAt: Math.floor(Date.now() / 1000) + 600,
      })}\n`
    );

    return;
  }

  if (sub !== undefined || !flags.has('--no-daemon')) {
    usage(`unsupported remote-control use in the fake: ${args.join(' ')}`);
  }

  needLogin();
  process.stdout.write(
    `${JSON.stringify({ mode: 'foreground', status: 'connected', serverName: 'fake-host', environmentId: 'env_fake', timedOut: false })}\n`
  );
  // Only Ctrl-C: SIGTERM keeps its default and kills at once, as in Codex.
  await serve(['SIGINT'], () => undefined);
};

/**
 * `codex login --device-auth` and `codex login status`.
 *
 * @param {string[]} args - Its flags
 * @returns {Promise<void>}
 */
const login = async args => {
  if (args[0] === 'status' && args.length === 1) {
    process.exit(existsSync(auth) ? 0 : 1);
  }

  if (args.join(' ') !== '--device-auth') {
    usage(`unexpected login arguments: ${args.join(' ')}`);
  }

  process.stdout.write(
    [
      'Follow these steps to sign in with ChatGPT using device code authorization:',
      '',
      '1. Open this link in your browser and sign in to your account',
      '   https://auth.openai.com/codex/device',
      '',
      '2. Enter this one-time code (expires in 15 minutes)',
      '   WXYZ-1234',
      '',
    ].join('\n')
  );
  await sleep(Number(process.env.FAKE_CODEX_LOGIN_MS ?? 200));

  if (process.env.FAKE_CODEX_LOGIN_FAIL) {
    fail('device code exchange failed: code expired');
  }

  writeFileSync(auth, '{"auth_mode":"chatgpt"}\n', { mode: 0o600 });
  process.stdout.write('Successfully logged in\n');
};

const argv = process.argv.slice(2);

if (argv[0] === '--version') {
  process.stdout.write('codex-cli 0.178.0\n');
  process.exit(0);
}

if (!home) {
  fail('CODEX_HOME is not set');
}

if (process.env.FAKE_CODEX_ARGV) {
  writeFileSync(
    process.env.FAKE_CODEX_ARGV,
    JSON.stringify({
      args: argv,
      env: Object.keys(process.env).filter(name =>
        name.startsWith('VESPIARY_')
      ),
    })
  );
}

const [command, ...rest] = withoutOverrides(argv);

if (command === 'app-server') {
  await appServer(rest);
} else if (command === 'remote-control') {
  await remoteControl(rest);
} else if (command === 'login') {
  await login(rest);
} else if (command === 'logout' && rest.length === 0) {
  rmSync(auth, { force: true });
  process.stdout.write('Successfully logged out\n');
} else {
  usage(`unrecognized subcommand '${command}'`);
}
