#!/usr/bin/env node
// Stand-in for gh and glab in git sign-in tests. The sign-in runs with its
// own HOME (VESPIARY_HOME/git/cli-logins/<name>), so the behaviour comes from
// `fake-git-cli.json` two levels up, in VESPIARY_HOME/git:
//   { "mode": "ok" | "fail" | "hang" | "silent", "token": "<token>",
//     "approveMs": <how long the person takes to enter the code> }
// Commands, shaped like the real CLIs' output:
//   auth login --web | --device     the device flow; stores the token
//   auth status                     gh: exit 0 with a login
//   auth token --hostname <host>    gh: prints the token
//   auth git-credential get         glab: the git credential helper
//   config get token --host <host>  glab: prints the stored token
//   config set client_id <id> ...   glab: keeps the client id in client_id
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const args = process.argv.slice(2);
const env = process.env;
const home = env.HOME ?? '.';
const configFile = join(home, '..', '..', 'fake-git-cli.json');
const config = existsSync(configFile)
  ? JSON.parse(readFileSync(configFile, 'utf8'))
  : {};
const glab =
  args.includes('--device') ||
  args.includes('git-credential') ||
  args[0] === 'config';
const configDir = (glab ? env.GLAB_CONFIG_DIR : env.GH_CONFIG_DIR) ?? home;
const tokenFile = join(configDir, 'token');
const hostname = args.includes('--hostname')
  ? args[args.indexOf('--hostname') + 1]
  : 'gitlab.com';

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
 * `auth login`: the device code, then the token once the person approves.
 *
 * @returns {Promise<number>} The exit code
 */
const login = async () => {
  if (config.mode === 'silent') {
    await hang();
  }

  print(
    glab
      ? `- Signing into ${hostname}\n\nFirst copy your one-time code: WVKTRKYN\nThen open this URL on any device to authorize: https://${hostname}/oauth/device\n\nNot this one: https://evil.example/oauth/device\n`
      : '! First copy your one-time code: \u001b[1mDC28-BD97\u001b[0m\nOpen this URL to continue in your web browser: https://github.com/login/device\n'
  );

  if (config.mode === 'fail') {
    process.stderr.write('Authorization: Bearer gho_leaked glpat-leaked\n');
    return 1;
  }

  if (config.mode === 'hang') {
    await hang();
  }

  await sleep(config.approveMs ?? 50);
  mkdirSync(configDir, { recursive: true });
  writeFileSync(tokenFile, config.token ?? 'gho_fake_token_1', {
    mode: 0o600,
  });
  writeFileSync(
    join(home, 'env.json'),
    JSON.stringify({
      HOME: env.HOME,
      XDG_CONFIG_HOME: env.XDG_CONFIG_HOME,
      XDG_RUNTIME_DIR: env.XDG_RUNTIME_DIR,
      GH_CONFIG_DIR: env.GH_CONFIG_DIR,
      GLAB_CONFIG_DIR: env.GLAB_CONFIG_DIR,
      GIT_CONFIG_GLOBAL: env.GIT_CONFIG_GLOBAL,
      GIT_CONFIG_NOSYSTEM: env.GIT_CONFIG_NOSYSTEM,
      GIT_CEILING_DIRECTORIES: env.GIT_CEILING_DIRECTORIES,
      XDG_CONFIG_DIRS: env.XDG_CONFIG_DIRS,
      GH_TOKEN: env.GH_TOKEN,
      DBUS_SESSION_BUS_ADDRESS: env.DBUS_SESSION_BUS_ADDRESS,
      BROWSER: env.BROWSER,
      args,
    })
  );
  print('✓ Authentication complete.\n✓ Logged in as octocat\n');

  return 0;
};

/**
 * Prints the stored token, as `gh auth token` and `glab config get` do.
 *
 * @returns {number} The exit code
 */
const printToken = () => {
  if (!existsSync(tokenFile)) {
    process.stderr.write('no oauth token found\n');

    return 1;
  }

  print(`${readFileSync(tokenFile, 'utf8')}\n`);

  return 0;
};

/**
 * glab's git credential helper: answers with the stored token.
 *
 * @returns {number} The exit code
 */
const credential = () => {
  const request = readFileSync(0, 'utf8');
  if (!existsSync(tokenFile) || !request.includes('host=')) {
    return 1;
  }

  print(
    `protocol=https\nhost=gitlab.com\nusername=oauth2\npassword=${readFileSync(tokenFile, 'utf8')}\n`
  );

  return 0;
};

/**
 * Runs the command the arguments name.
 *
 * @returns {Promise<number>} The exit code
 */
const main = async () => {
  const command = args.slice(0, 2).join(' ');
  if (command === 'auth login') {
    const code = await login();

    return code;
  }

  if (command === 'auth status') {
    return existsSync(tokenFile) ? 0 : 1;
  }

  if (command === 'auth token' || command === 'config get') {
    return printToken();
  }

  if (command === 'config set') {
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, 'client_id'), args.slice(2).join(' '));

    return 0;
  }

  if (command === 'auth git-credential') {
    return credential();
  }

  return 2;
};

process.exitCode = await main();
