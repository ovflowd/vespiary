import { parseJsonOrNull } from '#core/text.mjs';
import { parseInput } from '#core/validation.mjs';
import { selection as accessSelection } from '#src/githosts/catalogue.mjs';

import { enc } from '../arguments.mjs';
import { bind, clientOptions } from '../context.mjs';
import { readSecret } from '../input.mjs';
import { askTerms } from '../terms.mjs';
import { finishSignIn } from './git-sign-in.mjs';

/** @import { Command } from 'commander' */
/** @import { CommandContext, Io } from '../types.d.ts' */

/**
 * Use the same selection format as the REST API.
 * @param {Command} command - Host subcommand
 * @returns {Command} Command with JSON selection options
 */
const selectionOptions = command =>
  command
    .requiredOption('--auth <kind>', 'credential type')
    .requiredOption('--selection <json>', 'capability access levels as JSON');

/**
 * Inspect a sign-in plan before authorizing any access.
 * @param {Io} io - CLI streams
 * @param {Command} hosts - Host commands
 */
const registerDiscovery = (io, hosts) => {
  const discover = hosts
    .command('discover')
    .argument('<kind>', 'git host kind')
    .argument('<url>', 'HTTPS base URL')
    .description('check a git server before sign-in');
  bind(io, clientOptions(discover), async (ctx, kind, baseUrl) => {
    const client = await ctx.client();
    const report = await client.post('/git/hosts/discover', { kind, baseUrl });
    ctx.out.result(report);
  });
  const plan = hosts
    .command('permissions')
    .argument('<kind>', 'git host kind')
    .argument('<url>', 'HTTPS base URL')
    .description('plan scopes and token settings');
  bind(
    io,
    clientOptions(selectionOptions(plan)),
    async (ctx, kind, baseUrl) => {
      const client = await ctx.client();
      const selection = parseInput(
        accessSelection,
        parseJsonOrNull(ctx.opts.selection),
        'selection'
      );
      const report = await client.post('/git/hosts/permissions', {
        kind,
        baseUrl,
        auth: ctx.opts.auth,
        selection,
      });
      ctx.out.result(report);
    }
  );
};

/** Bind the CI cancellation settings.
 * @param {Command} hosts - Git host commands
 * @param {Io} io - CLI input and output
 */
function ciWriteActions(hosts, io) {
  for (const [command, enabled, description] of /** @type {const} */ ([
    [
      'enable-ci-write',
      true,
      'allow cancellation of queued and running workflows with the current App key',
    ],
    [
      'disable-ci-write',
      false,
      'turn off cancellation of queued and running workflows for a managed GitHub connection',
    ],
  ])) {
    const ciWrite = hosts
      .command(command)
      .argument('<id>', 'managed GitHub connection ID')
      .description(description);
    bind(io, clientOptions(ciWrite), async (ctx, id) => {
      const client = await ctx.client();
      const account = await client.patch(
        `/git/accounts/${enc(id)}/permissions`,
        {
          enableCiWrite: enabled,
        }
      );
      ctx.out.result(account);
    });
  }
}

/**
 * Verify the stored grants or replace a credential.
 * @param {Io} io - CLI streams
 * @param {Command} hosts - Host commands
 */
const registerGrantChanges = (io, hosts) => {
  const verify = hosts
    .command('verify')
    .argument('<id>', 'connection ID')
    .description('refresh the connection’s current grants');
  bind(io, clientOptions(verify), async (ctx, id) => {
    const client = await ctx.client();
    const report = await client.post(
      `/git/accounts/${enc(id)}/verify-grants`,
      {}
    );
    ctx.out.result(report);
  });
  ciWriteActions(hosts, io);
  const replace = hosts
    .command('replace')
    .argument('<id>', 'connection ID')
    .argument('<selection>', 'capability access levels as JSON')
    .description('verify and replace a PAT or GitHub App key')
    .option(
      '--confirm-writes',
      'confirm fine-grained write permissions checked on GitHub'
    )
    .option(
      '--secret <source>',
      'credential input (- for stdin or @file)',
      '-'
    );
  bind(io, clientOptions(replace), async (ctx, id, selected) => {
    const client = await ctx.client();
    const selection = parseInput(
      accessSelection,
      parseJsonOrNull(selected),
      'selection'
    );
    const token = await readSecret({
      value: ctx.opts.secret,
      io,
      out: ctx.out,
      flag: '--secret',
    });
    const account = await client.patch(`/git/accounts/${enc(id)}/permissions`, {
      selection,
      token,
      confirmWrites: ctx.opts.confirmWrites,
    });
    ctx.out.result(account);
  });
};

/**
 * Connect an approved host installation using the selected sign-in method.
 * @param {CommandContext} ctx - CLI context
 * @param {string} kind - Provider
 * @param {string} baseUrl - Host URL
 * @param {string} label - Connection label
 */
const connect = async (ctx, kind, baseUrl, label) => {
  const { clientId, accountId, auth } = ctx.opts;
  const selection = parseInput(
    accessSelection,
    parseJsonOrNull(ctx.opts.selection),
    'selection'
  );
  const permissions = { baseUrl, auth, selection };
  const client = await ctx.client();
  const receipt = await askTerms(ctx, kind);
  const host = new URL(baseUrl).host;
  const isDefault = Boolean(ctx.opts.default);
  if (auth === 'oauth') {
    const flow = await client.post('/git/hosts/oauth', {
      ...receipt,
      baseUrl,
      label,
      clientId,
      accountId,
      isDefault,
      selection,
    });
    ctx.out.result(flow, data => ctx.out.line(data.url));
    return;
  }
  const body = {
    ...receipt,
    host,
    hostType: kind,
    label,
    isDefault,
    permissions,
  };
  if (auth === 'device') {
    const session = await client.post('/git/device', {
      ...body,
      clientId,
      accountId,
    });
    await finishSignIn(ctx, session);
    return;
  }
  const secret = await readSecret({
    io: ctx.io,
    out: ctx.out,
    flag: '--secret',
    value: ctx.opts.secret,
  });
  const connected = await client.post('/git/accounts', {
    ...body,
    method: auth === 'app' ? 'github-app' : 'token',
    appId: ctx.opts.appId,
    secret,
  });
  ctx.out.result(connected);
};

/**
 * Register the git host lifecycle CLI.
 * @param {Io} io - CLI streams
 * @param {Command} git - Parent command
 */
export const registerGitHostCommands = (io, git) => {
  const hosts = git
    .command('hosts')
    .description('check git hosts and manage connection permissions');
  registerDiscovery(io, hosts);
  registerGrantChanges(io, hosts);
  const add = hosts
    .command('connect')
    .argument('<kind>', 'git host kind')
    .argument('<url>', 'HTTPS base URL')
    .argument('<label>', 'connection name')
    .description('connect using a token or app')
    .option('--secret <source>', 'credential input (- or @file)', '-')
    .option('--client-id <id>', 'OAuth app client id')
    .option('--app-id <id>', 'GitHub App ID')
    .option('--account-id <id>', 'OAuth account to re-authorize')
    .option('--default', 'use by default for this host')
    .option('--accept-terms', 'accept the git host terms');
  bind(io, clientOptions(selectionOptions(add)), connect);
  const finish = hosts
    .command('oauth-finish')
    .description('complete browser OAuth using the callback URL from stdin');
  bind(io, clientOptions(finish), async ctx => {
    const client = await ctx.client();
    const callback = await readSecret({
      io,
      out: ctx.out,
      flag: 'callback URL',
      value: '-',
    });
    const url = new URL(callback);
    const searchParams = url.hash.startsWith('#/integrations/git?')
      ? new URLSearchParams(url.hash.slice('#/integrations/git?'.length))
      : url.searchParams;
    const account = await client.post('/git/hosts/oauth/finish', {
      code: searchParams.get('code'),
      state: searchParams.get('state'),
    });
    ctx.out.result(account);
  });
};
