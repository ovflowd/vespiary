import { PROVIDER_IDS } from '#config/constants.mjs';
import { hasErrorCode, invalid } from '#core/errors.mjs';
import { MAX_ACCOUNT_WEIGHT } from '#services/constants.mjs';

import {
  ACCOUNT_REF,
  accountCredential,
  accountId,
  printLogin,
} from '../accounts.mjs';
import { choice, enc, examples, intArg } from '../arguments.mjs';
import { bind, clientOptions } from '../context.mjs';
import { readSecret } from '../input.mjs';
import { cancelLogin, runGuidedLogin } from '../login.mjs';
import { askTerms } from '../terms.mjs';
import {
  ACCOUNT_WINDOW_COLUMNS,
  fetchLimits,
  withWindows,
} from '../usage-windows.mjs';
import { registerAccountChecks } from './accounts-manage.mjs';

/** @import { Command } from 'commander' */
/** @import { Client, Column, CommandContext, Io } from '../types.d.ts' */

/**
 * Whether an account has a secret, with its fingerprint.
 *
 * @param {any} row - The account
 * @returns {string} `set (<fingerprint>)` or `-`
 */
const secretCell = row =>
  row.secret?.set ? `set (${row.secret.fingerprint})` : '-';

const WEIGHT_HELP =
  'share of automatic runs relative to other accounts, 0 for pinned runs only';

/** @type {Column[]} */
const ACCOUNT_COLUMNS = [
  { key: 'id' },
  { key: 'provider' },
  { key: 'label' },
  { key: 'authKind', label: 'auth' },
  { key: 'secret', get: secretCell },
  { key: 'enabled', format: 'yesNo' },
  { key: 'weight', align: 'right' },
  { key: 'share', align: 'right', format: 'percent' },
  ...ACCOUNT_WINDOW_COLUMNS,
  { key: 'lastUsed', label: 'last used', from: 'lastUsedAt', format: 'time' },
  { key: 'lastError', label: 'last error', max: 70, format: 'said' },
];

/**
 * The login command of a CLI-login account. A daemon without the providers
 * module has no login route; the account is added all the same.
 *
 * @param {Client} client - The daemon
 * @param {string} id - The account
 * @returns {Promise<any>} The login command, or null without the route
 */
const loginCommand = async (client, id) => {
  try {
    const login = await client.get(`/accounts/${enc(id)}/login`);

    return login;
  } catch (error) {
    if (hasErrorCode(error, 'E_NOT_FOUND')) {
      return null;
    }

    throw error;
  }
};

/**
 * Says that a new account waits for its provider to be turned on. Every node
 * has this setting for itself, so a satellite's jobs would wait too.
 *
 * @param {CommandContext} ctx - The command context
 * @param {Client} client - The daemon
 * @param {string} provider - The provider of the account
 * @returns {Promise<void>}
 */
const warnWhenOff = async (ctx, client, provider) => {
  const { value } = await client.get('/settings/providers');

  if (value[provider]?.enabled === false) {
    ctx.out.warn(
      `${provider} is turned off on this node. Turn it on with: vespiary config set providers.${provider}.enabled true`
    );
  }
};

/**
 * Adds a provider account, then signs a CLI login in with `--login`, or
 * prints how to.
 *
 * @param {CommandContext} ctx - The command context
 * @param {string} provider - The provider
 * @returns {Promise<void>}
 */
const addAccount = async (ctx, provider) => {
  const credential = await accountCredential(ctx, provider);
  const client = await ctx.client();
  const receipt = await askTerms(ctx, provider);
  const account = await client.post('/accounts', {
    ...receipt,
    provider,
    label: ctx.opts.label,
    ...credential,
    enabled: !ctx.opts.disabled,
    ...(ctx.opts.weight === undefined ? {} : { weight: ctx.opts.weight }),
  });
  const added = `added ${account.provider}/${account.label} (${account.id})`;

  if (ctx.opts.login) {
    if (!ctx.out.json) {
      ctx.out.success(added);
    }

    await runGuidedLogin(ctx, client, {
      id: account.id,
      method: ctx.opts.method,
    });

    return;
  }

  if (account.authKind !== 'cli_login') {
    ctx.out.result(account, () => ctx.out.success(added));
    await warnWhenOff(ctx, client, provider);

    return;
  }

  const login = await loginCommand(client, account.id);

  ctx.out.result({ ...account, login }, () => {
    ctx.out.success(added);

    if (login) {
      printLogin(ctx.out, login);
    }
  });
};

/**
 * The account changes the update flags ask for.
 *
 * @param {CommandContext} ctx - The command context
 * @returns {Promise<Record<string, unknown>>} The account patch
 */
const accountPatch = async ctx => {
  const { opts } = ctx;
  /** @type {Record<string, unknown>} */
  const patch = {};

  if (opts.label) {
    patch.label = opts.label;
  }

  if (opts.weight !== undefined) {
    patch.weight = opts.weight;
  }

  if (opts.limits) {
    try {
      patch.limits = JSON.parse(opts.limits);
    } catch {
      throw invalid('--limits must be JSON');
    }
  }

  const flag = opts.apiKey === undefined ? '--oauth-token' : '--api-key';
  const value = opts.apiKey ?? opts.oauthToken;

  if (opts.apiKey !== undefined || opts.oauthToken !== undefined) {
    patch.secret = await readSecret({ io: ctx.io, out: ctx.out, flag, value });
  }

  return patch;
};

/** @param {Io} io - Streams and environment
 * @param {Command} accounts - Parent command */
const registerShow = (io, accounts) => {
  const show = accounts
    .command('show')
    .argument('<account>', ACCOUNT_REF)
    .description('show one account');
  bind(io, clientOptions(show), async (ctx, ref) => {
    const client = await ctx.client();
    const id = await accountId(client, ref);
    const account = await client.get(`/accounts/${enc(id)}`);
    ctx.out.result(account);
  });
};

/**
 * Registers `accounts ls` and `accounts add`.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} accounts - The `accounts` command
 * @returns {void}
 */
const registerListAndAdd = (io, accounts) => {
  const ls = accounts
    .command('ls')
    .alias('list')
    .option(
      '--provider <id>',
      'only this provider',
      choice(PROVIDER_IDS, 'provider')
    )
    .description('list accounts');

  bind(io, clientOptions(ls), async ctx => {
    const client = await ctx.client();
    const listed = await client.get('/accounts', {
      provider: ctx.opts.provider,
    });
    const limits = await fetchLimits(client);
    const body = { accounts: withWindows(listed.accounts, limits) };

    ctx.out.result(body, data =>
      ctx.out.table(data.accounts, ACCOUNT_COLUMNS, { empty: 'no accounts' })
    );
  });

  const add = accounts
    .command('add')
    .argument(
      '<provider>',
      PROVIDER_IDS.join('|'),
      choice(PROVIDER_IDS, 'provider')
    )
    .option('--label <label>', 'name to tell accounts apart', 'default')
    .option(
      '--api-key [value]',
      'API key: - (stdin, or a hidden prompt), @file or env:NAME'
    )
    .option(
      '--oauth-token [value]',
      'OAuth token: - (stdin, or a hidden prompt), @file or env:NAME'
    )
    .option('--cli-login', "use the CLI's own login state on this machine")
    .option(
      '--login',
      'sign it in right away through the daemon (CLI login, or a Claude OAuth token from setup-token)'
    )
    .option('--method <method>', 'the sign-in method for --login')
    .option(
      '--weight <n>',
      WEIGHT_HELP,
      intArg({ min: 0, max: MAX_ACCOUNT_WEIGHT })
    )
    .option('--disabled', 'add it disabled')
    .description('add a provider account');

  examples(add, [
    'vespiary accounts add claude --cli-login',
    'vespiary accounts add codex --cli-login --login',
    'vespiary accounts add codex --api-key env:OPENAI_API_KEY',
    'claude setup-token | vespiary accounts add claude --label team --oauth-token -',
  ]);
  add.option('--accept-terms', 'accept service terms and usage policies');
  bind(io, clientOptions(add), addAccount);
};

/**
 * Registers `accounts login`.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} accounts - The `accounts` command
 * @returns {void}
 */
const registerLogin = (io, accounts) => {
  const login = accounts
    .command('login')
    .argument('<account>', ACCOUNT_REF)
    .option(
      '--method <method>',
      'the sign-in method (see --print), e.g. console or setup-token for Claude'
    )
    .option(
      '--node <node>',
      'sign it in on this satellite, by id or name, over its tunnel (default: the node that answers)'
    )
    .option('--print', 'only print the login command and the methods')
    .option('--qr', 'also draw the link as a QR code, to open it on a phone')
    .option(
      '--cancel',
      'cancel the running sign-in of the account, whoever started it'
    )
    .description(
      "sign an account in through the daemon's node: prints a link and a code, takes the code the page shows"
    );

  examples(login, [
    'vespiary accounts login codex/default',
    'vespiary accounts login claude/team --method setup-token',
    'vespiary accounts login codex/default --qr',
    'vespiary accounts login codex/default --node gpu-box',
    'vespiary accounts login acc_123 --url https://vespiary.example',
    'vespiary accounts login codex/default --cancel',
  ]);
  bind(io, clientOptions(login), async (ctx, ref) => {
    const { method, node } = ctx.opts;

    if (ctx.opts.print && node !== undefined) {
      throw invalid(
        '--print shows the command for the node that answers: sign in on another with --node alone'
      );
    }

    const client = await ctx.client();
    const id = await accountId(client, ref);

    if (ctx.opts.print) {
      const body = await client.get(`/accounts/${enc(id)}/login`);

      ctx.out.result(body, data => printLogin(ctx.out, data));

      return;
    }

    if (ctx.opts.cancel) {
      await cancelLogin(ctx, client, { id, node });

      return;
    }

    await runGuidedLogin(ctx, client, { id, method, node });
  });
};

/**
 * Registers `accounts update`.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} accounts - The `accounts` command
 * @returns {void}
 */
const registerUpdate = (io, accounts) => {
  const update = accounts
    .command('update')
    .argument('<account>', ACCOUNT_REF)
    .option('--label <label>', 'new label')
    .option('--api-key [value]', 'replace the API key: -, @file or env:NAME')
    .option(
      '--oauth-token [value]',
      'replace the OAuth token: -, @file or env:NAME'
    )
    .option(
      '--weight <n>',
      WEIGHT_HELP,
      intArg({ min: 0, max: MAX_ACCOUNT_WEIGHT })
    )
    .option('--limits <json>', 'provider limits as JSON')
    .description('change an account (label, credential, weight, limits)');

  bind(io, clientOptions(update), async (ctx, ref) => {
    const client = await ctx.client();
    const id = await accountId(client, ref);
    const patch = await accountPatch(ctx);

    if (Object.keys(patch).length === 0) {
      throw invalid('nothing to change');
    }

    const account = await client.patch(`/accounts/${enc(id)}`, patch);

    ctx.out.result(account, () =>
      ctx.out.success(`updated ${account.provider}/${account.label}`)
    );
  });
};

/**
 * Registers `vespiary accounts`: provider credentials.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} program - The root command
 * @returns {void}
 */
export const registerAccountCommands = (io, program) => {
  const accounts = program
    .command('accounts')
    .description('provider credentials the swarm and orchestrator use');

  registerListAndAdd(io, accounts);
  registerShow(io, accounts);
  registerLogin(io, accounts);
  registerUpdate(io, accounts);
  registerAccountChecks(io, accounts);
};
