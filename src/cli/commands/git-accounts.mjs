import { setTimeout as sleep } from 'node:timers/promises';

import { invalid } from '#core/errors.mjs';
import { minimalEnv, runCommand } from '#core/process.mjs';

import { choice, enc } from '../arguments.mjs';
import { bind, clientOptions } from '../context.mjs';
import { readSecret } from '../input.mjs';
import { onInterrupt } from '../interrupt.mjs';
import { CliExit } from '../prompts.mjs';
import { printSignInQr } from '../sign-in-qr.mjs';

/** @import { Command } from 'commander' */
/** @import { Column, CommandContext, Io } from '../types.d.ts' */

const POLL_MS = 2000;
const CLI_TOKEN_TIMEOUT_MS = 15_000;

/**
 * The default column of a row: yes, or nothing.
 *
 * @param {any} row - An account or profile
 * @returns {string} The cell
 */
const defaultCell = row => (row.isDefault ? 'yes' : '');

/**
 * The status of the last test or check.
 *
 * @param {any} row - An account or profile
 * @returns {string} The cell
 */
export const checkCell = row => row.lastCheck?.status ?? 'unchecked';

/**
 * Which CLI the account gives jobs with `--tools`: gh, glab, or nothing.
 *
 * @param {any} row - An account
 * @returns {string} The cell
 */
export const jobToolsCell = row => row.jobTools?.cli ?? '';

/** @type {Column[]} */
export const ACCOUNT_COLUMNS = [
  { key: 'id' },
  { key: 'label', max: 30 },
  { key: 'host' },
  { key: 'method' },
  { key: 'default', get: defaultCell },
  { key: 'tools', get: jobToolsCell },
  { key: 'check', get: checkCell },
  { key: 'expires', from: 'expiresAt', format: 'time' },
];

/**
 * Prints a check's verdict, what is missing and each repository, and exits 1
 * when it failed.
 *
 * @param {CommandContext} ctx - The command context
 * @param {any} check - The check
 * @returns {void}
 */
export const reportCheck = (ctx, check) => {
  ctx.out.result(check, data => {
    const line = `${data.status}: ${data.detail}`;
    if (data.status === 'ok') {
      ctx.out.success(line);
    } else if (data.status === 'info') {
      ctx.out.info(line);
    } else {
      ctx.out.warn(line);
    }

    for (const permission of data.missing ?? []) {
      ctx.out.line(`  needs ${permission}`);
    }

    for (const repo of data.repos ?? []) {
      ctx.out.line(
        `  ${repo.ok ? 'ok  ' : 'FAIL'} ${repo.repo}: ${repo.detail}`
      );
    }
  });
  if (check.status === 'fail') {
    throw new CliExit(1);
  }
};

/**
 * A token a local gh or glab login holds, for `--from-gh` and `--from-glab`:
 * the CLI reads it on this machine and sends it to the daemon once.
 *
 * @param {CommandContext} ctx - The command context
 * @param {'gh' | 'glab'} tool - Which CLI
 * @param {string} host - The host it is logged in to
 * @returns {Promise<string>} The token
 */
const cliToken = async (ctx, tool, host) => {
  const args =
    tool === 'gh'
      ? ['auth', 'token', '--hostname', host]
      : ['config', 'get', 'token', '--host', host];
  const { env } = ctx.io;
  const result = await runCommand(tool, args, {
    env: {
      ...minimalEnv(env),
      HOME: env.HOME,
      XDG_CONFIG_HOME: env.XDG_CONFIG_HOME,
      GH_CONFIG_DIR: env.GH_CONFIG_DIR,
    },
    timeoutMs: CLI_TOKEN_TIMEOUT_MS,
  });
  const token = result.stdout.trim();
  if (result.code !== 0 || !token) {
    throw invalid(
      `${tool} has no token for ${host}: log in with ${tool} auth login first`
    );
  }

  return token;
};

/**
 * The secret of a new account: a flag, a local gh/glab login, or none for a
 * generated SSH key.
 *
 * @param {CommandContext} ctx - The command context
 * @returns {Promise<string | undefined>} The secret
 */
const accountSecret = async ctx => {
  const { opts } = ctx;
  if (opts.fromGh || opts.fromGlab) {
    const token = await cliToken(ctx, opts.fromGh ? 'gh' : 'glab', opts.host);

    return token;
  }

  if (opts.generate) {
    return undefined;
  }

  const keyed = opts.method === 'ssh' || opts.method === 'github-app';
  const secret = await readSecret({
    io: ctx.io,
    out: ctx.out,
    flag: '--secret',
    value: opts.secret ?? true,
    label: keyed ? 'Private key (PEM)' : 'Token',
  });

  return secret;
};

/**
 * Adds an account and says what to do next.
 *
 * @param {CommandContext} ctx - The command context
 * @param {string} label - The account's label
 * @returns {Promise<void>}
 */
const addAccount = async (ctx, label) => {
  const { opts } = ctx;
  const secret = await accountSecret(ctx);
  const client = await ctx.client();
  const account = await client.post('/git/accounts', {
    label,
    host: opts.host,
    ...(opts.type ? { hostType: opts.type } : {}),
    ...(opts.apiUrl ? { apiUrl: opts.apiUrl } : {}),
    method: opts.method,
    ...(opts.username ? { username: opts.username } : {}),
    ...(opts.appId ? { appId: opts.appId } : {}),
    ...(secret ? { secret } : {}),
    generate: Boolean(opts.generate),
    isDefault: Boolean(opts.default),
  });
  ctx.out.result(account, data => {
    ctx.out.success(`added ${data.label} (${data.id})`);
    if (data.publicKey) {
      ctx.out.line(
        'Register this public key on the host (a deploy key with write access, or an SSH key of the user):'
      );
      ctx.out.line(data.publicKey);
    }

    ctx.out.line(`Then check it: vespiary git accounts test ${data.label}`);
  });
};

/**
 * Registers `git accounts add`.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} accounts - The `git accounts` command
 * @returns {void}
 */
const registerAdd = (io, accounts) => {
  const add = accounts
    .command('add')
    .argument('<label>', 'a name for the account')
    .requiredOption('--host <host>', 'github.com, gitlab.com or your server')
    .option(
      '--type <type>',
      'github, gitlab, gitea or generic (known hosts need none)',
      choice(['github', 'gitlab', 'gitea', 'generic'], 'host type')
    )
    .option('--api-url <url>', "the host's API, when not the default")
    .option(
      '--method <method>',
      'token, github-app or ssh (oauth: git accounts login)',
      choice(['token', 'github-app', 'ssh'], 'method'),
      'token'
    )
    .option('--username <name>', 'HTTPS username (default: per host)')
    .option('--app-id <id>', 'the GitHub App id (github-app)')
    .option(
      '--secret <value>',
      'token or private key: - (stdin or prompt, default), @file or env:NAME'
    )
    .option('--generate', 'ssh: generate a key and print its public key')
    .option('--from-gh', "take this machine's gh login token for --host")
    .option('--from-glab', "take this machine's glab login token for --host")
    .option('--default', "make it the host's default account")
    .description(
      'add a git account (its secret is stored encrypted and never shown)'
    );
  bind(io, clientOptions(add), addAccount);
};

/**
 * The fields `git accounts set` changes.
 *
 * @param {CommandContext} ctx - The command context
 * @returns {Promise<Record<string, unknown>>} The patch
 */
const accountPatch = async ctx => {
  const { opts } = ctx;
  /** @type {Record<string, unknown>} */
  const patch = {
    ...(opts.label ? { label: opts.label } : {}),
    ...(opts.username ? { username: opts.username } : {}),
    ...(opts.apiUrl ? { apiUrl: opts.apiUrl } : {}),
    ...(opts.default === undefined ? {} : { isDefault: opts.default }),
  };
  if (opts.secret) {
    patch.secret = await readSecret({
      io: ctx.io,
      out: ctx.out,
      flag: '--secret',
      value: opts.secret,
    });
  }

  return patch;
};

/**
 * Registers `git accounts set`, `rm` and `test`.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} accounts - The `git accounts` command
 * @returns {void}
 */
const registerChanges = (io, accounts) => {
  const set = accounts
    .command('set')
    .argument('<account>', 'id or label')
    .option('--label <label>', 'rename it')
    .option('--username <name>', 'HTTPS username')
    .option('--api-url <url>', "the host's API")
    .option('--secret <value>', 'a new token or key: -, @file or env:NAME')
    .option('--default', "make it the host's default")
    .option('--no-default', 'stop it being the default')
    .description('change an account');
  bind(io, clientOptions(set), async (ctx, id) => {
    const patch = await accountPatch(ctx);
    const client = await ctx.client();
    const account = await client.patch(`/git/accounts/${enc(id)}`, patch);
    ctx.out.result(account, data => ctx.out.success(`updated ${data.label}`));
  });

  const rm = accounts
    .command('rm')
    .alias('remove')
    .argument('<account>', 'id or label')
    .description('remove an account and its secret');
  bind(io, clientOptions(rm, { yes: true }), async (ctx, id) => {
    await ctx.confirm(`Remove git account ${id} and its secret?`);
    const client = await ctx.client();
    await client.delete(`/git/accounts/${enc(id)}`);
    ctx.out.result({ id, deleted: true }, () =>
      ctx.out.success(`removed ${id}`)
    );
  });

  const test = accounts
    .command('test')
    .argument('<account>', 'id or label')
    .description(
      'ask the host who the credential is, its scopes and expiry, and check every repository it serves'
    );
  bind(io, clientOptions(test), async (ctx, id) => {
    const client = await ctx.client();
    const check = await client.post(`/git/accounts/${enc(id)}/test`, {});
    reportCheck(ctx, check);
  });
};

/**
 * Follows a device sign-in until it ends, cancelling it on Ctrl-C, from
 * before `--qr` asks for the link's QR code on.
 *
 * @param {CommandContext} ctx - The command context
 * @param {any} session - The started session
 * @returns {Promise<any>} The final session
 */
const followDevice = async (ctx, session) => {
  const client = await ctx.client();
  using interrupt = onInterrupt();
  if (ctx.opts.qr) {
    await printSignInQr(ctx, client, `/git/device/${enc(session.id)}/qr`);
  }

  let current = session;
  while (current.state === 'waiting') {
    await sleep(POLL_MS);
    if (interrupt.signal.aborted) {
      await client.delete(`/git/device/${enc(session.id)}`);

      throw new CliExit(130);
    }

    current = await client.post(`/git/device/${enc(session.id)}/poll`, {});
  }

  return current;
};

/**
 * Runs the device flow for an account and reports how it ended.
 *
 * @param {CommandContext} ctx - The command context
 * @param {string} label - The account's label
 * @returns {Promise<void>}
 */
const deviceLogin = async (ctx, label) => {
  const { opts } = ctx;
  let clientSecret;
  if (opts.clientSecret) {
    clientSecret = await readSecret({
      io: ctx.io,
      out: ctx.out,
      flag: '--client-secret',
      value: opts.clientSecret,
    });
  }

  const client = await ctx.client();
  const session = await client.post('/git/device', {
    label,
    host: opts.host,
    clientId: opts.clientId,
    ...(opts.type ? { hostType: opts.type } : {}),
    ...(opts.apiUrl ? { apiUrl: opts.apiUrl } : {}),
    ...(clientSecret ? { clientSecret } : {}),
    ...(opts.scope ? { scope: opts.scope } : {}),
    isDefault: Boolean(opts.default),
  });
  ctx.out.info(`Open ${session.verificationUri} and enter ${session.userCode}`);
  const done = await followDevice(ctx, session);
  ctx.out.result(done, data =>
    data.state === 'done'
      ? ctx.out.success(`signed in: account ${data.accountId}`)
      : ctx.out.warn(`${data.state}: ${data.detail ?? ''}`)
  );
  if (done.state !== 'done') {
    throw new CliExit(1);
  }
};

/**
 * Registers `git accounts login`: the OAuth device flow.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} accounts - The `git accounts` command
 * @returns {void}
 */
const registerLogin = (io, accounts) => {
  const login = accounts
    .command('login')
    .argument('<label>', 'the account to create, or sign in again')
    .requiredOption('--host <host>', 'github.com, gitlab.com or your server')
    .requiredOption(
      '--client-id <id>',
      'the client id of your GitHub App or OAuth app, with device flow enabled'
    )
    .option(
      '--type <type>',
      'github or gitlab',
      choice(['github', 'gitlab'], 'host type')
    )
    .option('--api-url <url>', "the host's API")
    .option(
      '--client-secret <value>',
      'kept to refresh expiring tokens: -, @file or env:NAME'
    )
    .option('--scope <scopes>', 'the scopes to ask for')
    .option('--default', "make it the host's default")
    .option('--qr', 'also draw the link as a QR code, to open it on a phone')
    .description(
      'sign an account in with the OAuth device flow: enter the code shown in a browser'
    );
  bind(io, clientOptions(login), deviceLogin);
};

/**
 * Registers `vespiary git accounts`.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} git - The `git` command
 * @returns {void}
 */
export const registerGitAccountCommands = (io, git) => {
  const accounts = git
    .command('accounts')
    .description('how Vespiary reaches git hosts (tokens, Apps, SSH keys)');
  const ls = accounts.command('ls').alias('list').description('list accounts');
  bind(io, clientOptions(ls), async ctx => {
    const client = await ctx.client();
    const body = await client.get('/git/accounts');
    ctx.out.result(body, data =>
      ctx.out.table(data.accounts, ACCOUNT_COLUMNS, {
        empty: 'no git accounts',
      })
    );
  });

  registerAdd(io, accounts);
  registerChanges(io, accounts);
  registerLogin(io, accounts);
};
