import { invalid } from '#core/errors.mjs';
import { integrationKind } from '#integrations/catalog.mjs';

import { enc, examples } from '../arguments.mjs';
import { bind, clientOptions, handOff } from '../context.mjs';

/** @import { Command } from 'commander' */
/** @import { IntegrationKind } from '#integrations/types.d.ts' */
/** @import { CommandContext, Io } from '../types.d.ts' */

/**
 * The output options given to the umbrella, as arguments for the command it
 * hands off to. The daemon options are not among them: the hand-off reuses
 * the umbrella's client, so `--token -` is read once.
 *
 * @param {Record<string, unknown>} opts - The umbrella command's options
 * @returns {string[]} The arguments
 */
const outputArgs = opts => [
  ...(opts.json ? ['--json'] : []),
  ...(opts.yes ? ['--yes'] : []),
];

/**
 * The arguments `integrations add <kind>` hands off: the group's command,
 * what was given, and the kind's defaults that were not.
 *
 * @param {IntegrationKind} kind - The kind
 * @param {string[]} rest - The arguments after the kind
 * @returns {string[]} The arguments of the group's command
 */
export const addArgv = (kind, rest) => {
  /**
   * Whether the arguments give an option.
   *
   * @param {string} flag - The option, such as `--host`
   * @returns {boolean} True when it is among them
   */
  const given = flag =>
    rest.some(arg => arg === flag || arg.startsWith(`${flag}=`));
  const defaults = Object.entries(kind.defaults).flatMap(([flag, value]) =>
    given(flag) ? [] : [flag, value]
  );

  return [...kind.argv, ...rest, ...defaults];
};

/**
 * The command that signs an integration in again, where it has a sign-in:
 * `accounts login` for an agent, the OAuth device flow for a git account.
 * The device flow keeps the account's client secret unless `--client-secret`
 * gives another; `--scope` asks for other scopes than the default.
 *
 * @param {CommandContext} ctx - The command context
 * @param {any} found - The integration
 * @returns {Promise<string[]>} The arguments of that command
 */
const loginArgv = async (ctx, found) => {
  const { opts } = ctx;

  if (!found.signIn) {
    throw invalid(
      `${found.id} has no sign-in: replace its credential with its group's command (vespiary integrations kinds)`
    );
  }

  if (found.group === 'agent') {
    if (opts.clientSecret || opts.scope) {
      throw invalid('--client-secret and --scope are for git accounts');
    }

    return ['accounts', 'login', found.ref, ...(opts.qr ? ['--qr'] : [])];
  }

  const client = await ctx.client();
  const { accounts } = await client.get('/git/accounts');
  const account = accounts.find(
    (/** @type {any} */ item) => item.id === found.ref
  );

  return [
    'git',
    'accounts',
    'login',
    account.label,
    '--host',
    account.host,
    '--client-id',
    account.clientId,
    '--type',
    account.hostType,
    ...(account.apiUrl ? ['--api-url', account.apiUrl] : []),
    ...(opts.clientSecret ? ['--client-secret', opts.clientSecret] : []),
    ...(opts.acceptTerms ? ['--accept-terms'] : []),
    ...(opts.scope ? ['--scope', opts.scope] : []),
    ...(opts.qr ? ['--qr'] : []),
  ];
};

/**
 * Reads an integration and checks its group is one of `groups`.
 *
 * @param {CommandContext} ctx - The command context
 * @param {string} id - The integration
 * @param {{ groups: string[], what: string }} need - The groups the command
 * works for, and what it does
 * @returns {Promise<any>} The integration
 */
const integrationOf = async (ctx, id, { groups, what }) => {
  const client = await ctx.client();
  const found = await client.get(`/integrations/${enc(id)}`);

  if (!groups.includes(found.group)) {
    throw invalid(`${what} works for ${groups.join(' and ')} integrations`);
  }

  return found;
};

/**
 * Registers `integrations add`, which hands off to the group's own command.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} integrations - The `integrations` command
 * @param {Command} program - The root command, which parses the hand-off
 * @returns {void}
 */
const registerAdd = (io, integrations, program) => {
  const add = integrations
    .command('add')
    .argument('<kind>', 'claude, github, sftp, github-actions, telegram…')
    .argument('[args...]', "the group command's arguments and options")
    .allowUnknownOption()
    .passThroughOptions()
    .description(
      'connect one: hands off to accounts add, git accounts add, projects sources add, runners add, messaging add or config set'
    );

  examples(add, [
    'vespiary integrations add claude --cli-login --login',
    'vespiary integrations add github work --secret -',
    'vespiary integrations add sftp web --host files.example --user deploy --key @~/.ssh/deploy',
    'vespiary integrations add telegram --bot-token env:TELEGRAM_BOT_TOKEN',
    'vespiary integrations add ollama qwen3-coder:30b',
  ]);
  bind(io, add, async (_ctx, kind, rest) => {
    await program.parseAsync(addArgv(integrationKind(kind), rest), {
      from: 'user',
    });
  });
};

/**
 * The command that lists what an integration's import dialog shows: a git
 * account's repositories, or a file remote's folder.
 *
 * @param {any} found - The integration
 * @param {string} path - The folder, for a file remote
 * @param {Record<string, any>} opts - `--search` and `--refresh`
 * @returns {string[]} The arguments of that command
 */
const reposArgv = (found, path, opts) =>
  found.group === 'git'
    ? [
        'projects',
        'repos',
        found.ref,
        ...(opts.search ? ['--search', opts.search] : []),
        ...(opts.refresh ? ['--refresh'] : []),
      ]
    : ['projects', 'sources', 'browse', found.ref, path];

/**
 * Registers `integrations login`, which signs an integration in again.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} integrations - The `integrations` command
 * @param {Command} program - The root command, which parses the hand-off
 * @returns {void}
 */
const registerLogin = (io, integrations, program) => {
  const login = integrations
    .command('login')
    .option('--accept-terms', 'accept git host terms')
    .argument('<id>', 'an agent account or a device sign-in git account')
    .option(
      '--client-secret <value>',
      'git: a new client secret to refresh tokens with (the account keeps its own otherwise): -, @file or env:NAME'
    )
    .option('--scope <scopes>', 'git: the scopes to ask for')
    .option('--qr', 'also draw the link as a QR code, to open it on a phone')
    .description('sign an integration in again, where it has a sign-in');

  examples(login, [
    'vespiary integrations login agent:codex/default',
    'vespiary integrations login git:work --scope "repo read:org"',
  ]);
  bind(io, clientOptions(login), async (ctx, id) => {
    const client = await ctx.client();
    const found = await client.get(`/integrations/${enc(id)}`);
    const argv = await loginArgv(ctx, found);

    await handOff(ctx, program, [...argv, ...outputArgs(ctx.opts)]);
  });
};

/**
 * Registers `integrations repos` and `pin`, which hand off to the project
 * sources commands.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} integrations - The `integrations` command
 * @param {Command} program - The root command, which parses the hand-off
 * @returns {void}
 */
const registerSources = (io, integrations, program) => {
  const repos = integrations
    .command('repos')
    .argument('<id>', 'a git account (git:…) or a file remote (file:…)')
    .argument('[path]', 'file remotes: the folder under the root', '')
    .option('--search <text>', 'git: only repositories matching this')
    .option('--refresh', 'git: ask the host again instead of the cache')
    .description(
      'what the import dialog shows: the repositories a git account reaches, or the folders of a file remote'
    );

  bind(io, clientOptions(repos), async (ctx, id, path) => {
    const found = await integrationOf(ctx, id, {
      groups: ['git', 'file'],
      what: 'repos',
    });
    const argv = reposArgv(found, path, ctx.opts);

    await handOff(ctx, program, [...argv, ...outputArgs(ctx.opts)]);
  });

  const pin = integrations
    .command('pin')
    .argument('<id>', 'an SFTP or SCP remote (file:…)')
    .option('--fingerprint <SHA256:...>', 'the key to pin, as you compared it')
    .description("pin (or re-pin) an SSH remote's host key");

  bind(io, clientOptions(pin, { yes: true }), async (ctx, id) => {
    const found = await integrationOf(ctx, id, {
      groups: ['file'],
      what: 'pin',
    });
    const fingerprint = ctx.opts.fingerprint
      ? ['--fingerprint', ctx.opts.fingerprint]
      : [];
    const argv = ['projects', 'sources', 'pin', found.ref, ...fingerprint];

    await handOff(ctx, program, [...argv, ...outputArgs(ctx.opts)]);
  });
};

/**
 * Registers the umbrella commands that hand off to each group's own: the
 * umbrella adds no second way to connect anything.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} integrations - The `integrations` command
 * @param {Command} program - The root command
 * @returns {void}
 */
export const registerIntegrationHandOffs = (io, integrations, program) => {
  registerAdd(io, integrations, program);
  registerLogin(io, integrations, program);
  registerSources(io, integrations, program);
};
