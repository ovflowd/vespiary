import { jobCapacityText } from '#executor/capacity.mjs';
import { CHECKS } from '#providers/conformance/checks.mjs';

import { ACCOUNT_REF, accountId } from '../accounts.mjs';
import { choice, enc } from '../arguments.mjs';
import { CHECK_MARKS } from '../constants.mjs';
import { bind, clientOptions } from '../context.mjs';
import { tell } from '../output.mjs';
import { CliExit } from '../prompts.mjs';
import { parseProviderSpec } from '../values.mjs';

/** @import { Command } from 'commander' */
/** @import { CheckResult } from '#providers/conformance/types.d.ts' */
/** @import { Column, CommandContext, Io, Output } from '../types.d.ts' */

/**
 * Whether a provider can fill a role: its verdict for the role is a problem,
 * or nothing when it can.
 *
 * @param {string} role - The role
 * @returns {(row: any) => string} The column getter
 */
const roleCell = role => row => (row.roles[role] ? 'no' : 'yes');

/**
 * Whether the CLI is installed, with its version and how it was found.
 *
 * @param {any} detected - The detection result
 * @returns {string} `no`, `yes` or the version
 */
const installedText = detected => {
  if (!detected?.installed) {
    return 'no';
  }

  if (!detected.version) {
    return 'yes';
  }

  return detected.via
    ? `${detected.version} (${detected.via})`
    : detected.version;
};

/**
 * Whether the CLI is logged in, when detection could tell.
 *
 * @param {boolean | undefined | null} value - The login state
 * @returns {string} `yes`, `no` or `?`
 */
const authText = value => {
  if (value === true) {
    return 'yes';
  }

  return value === false ? 'no' : '?';
};

/**
 * The installed column of a provider row.
 *
 * @param {any} row - The provider
 * @returns {string} The installed text
 */
const installedCell = row => installedText(row.detected);

/**
 * Whether the provider is logged in on this node, and through which account
 * when not the CLI's default home. A local model has no login: whether its
 * server answers matters instead. A missing login the node does not need
 * says why, so a primary whose jobs run on satellites does not look broken.
 *
 * @param {any} provider - The provider
 * @returns {string} The login text
 */
const loginText = provider => {
  const local = provider.detected?.local;
  if (local) {
    if (local.refused) {
      return 'no login (server not used)';
    }

    return local.running ? 'no login (server up)' : 'no login (server down)';
  }

  const text = authText(provider.detected?.authenticated);
  const login = provider.login;

  if (login?.account && provider.detected?.authenticated === true) {
    return `${text} (account ${login.account.label})`;
  }

  if (login?.needed === false && provider.detected?.authenticated === false) {
    return provider.enabled
      ? `${text} (not needed on this node)`
      : `${text} (provider disabled)`;
  }

  return text;
};

/**
 * Which node the statuses describe, since logins are per node, and how many
 * jobs it runs at once.
 *
 * @param {any} node - The `node` of GET /providers
 * @returns {string} The node line
 */
const nodeText = node => {
  const capacity = node.jobCapacity
    ? jobCapacityText(node.jobCapacity)
    : node.capacity;

  return `on node ${node.name} (${node.id}, ${node.mode}), capacity ${capacity}`;
};

/** @type {Column[]} */
const PROVIDER_COLUMNS = [
  { key: 'id' },
  { key: 'enabled', format: 'yesNo' },
  { key: 'installed', get: installedCell },
  { key: 'auth', label: 'logged in', get: loginText },
  { key: 'orchestrator', get: roleCell('orchestrator') },
  { key: 'swarm', get: roleCell('swarm') },
  { key: 'research', get: roleCell('research') },
];

/**
 * Prints why a provider cannot fill each role it cannot.
 *
 * @param {Output} out - The output
 * @param {any} provider - The provider
 * @returns {void}
 */
const printVerdicts = (out, provider) => {
  for (const [role, problem] of Object.entries(provider.roles ?? {})) {
    if (problem) {
      out.line(`  ${out.style('dim', `${provider.id} ${role}:`)} ${problem}`);
    }
  }
};

/**
 * A model size in GB, when the runtime reports one.
 *
 * @param {number | undefined} bytes - The size in bytes
 * @returns {string} Such as `18.6 GB`, or an empty string
 */
const sizeText = bytes =>
  bytes === undefined ? '' : `${(bytes / 1e9).toFixed(1)} GB`;

/**
 * The size column of a model row.
 *
 * @param {any} row - A model
 * @returns {string} Its size, or an empty string
 */
const sizeCell = row => sizeText(row.size);

/**
 * The configured column of a model row.
 *
 * @param {any} row - A model
 * @returns {string} `yes` for the configured model
 */
const configuredCell = row => (row.configured ? 'yes' : '');

/** @type {Column[]} */
const MODEL_COLUMNS = [
  { key: 'name', label: 'model' },
  { key: 'detail' },
  { key: 'size', get: sizeCell },
  { key: 'configured', get: configuredCell },
];

/**
 * The runtime lines of a local model provider.
 *
 * @param {any} local - `detected.local` of the provider
 * @returns {[string, string][]} Label and value pairs
 */
const localPairs = local => [
  ['runtime', `${local.runtime}${local.version ? ` ${local.version}` : ''}`],
  ['server', `${local.url} (${local.running ? 'running' : 'not running'})`],
  ['models', local.models.map((/** @type {any} */ m) => m.name).join(', ')],
];

/**
 * Prints one provider in detail.
 *
 * @param {Output} out - The output
 * @param {any} provider - The provider
 * @returns {void}
 */
const printProvider = (out, provider) => {
  const capabilities = Object.entries(provider.capabilities)
    .filter(([, on]) => on)
    .map(([name]) => name)
    .join(', ');

  out.pairs([
    ['provider', `${provider.label} (${provider.id})`],
    ['enabled', provider.enabled ? 'yes' : 'no'],
    ['installed', installedText(provider.detected)],
    ['logged in', loginText(provider)],
    ['detail', provider.detected?.detail ?? ''],
    ['capabilities', capabilities],
    ['credentials', provider.credentialEnv.join(', ') || '-'],
    ['node', provider.node ? nodeText(provider.node) : ''],
    ...(provider.detected?.local ? localPairs(provider.detected.local) : []),
  ]);
  printVerdicts(out, provider);
};

/**
 * Prints how one conformance check went.
 *
 * @param {CommandContext} ctx - The command context
 * @param {CheckResult} result - The check's result
 * @returns {void}
 */
const printCheck = (ctx, { check, ok, detail, ms }) => {
  const [color, mark] = CHECK_MARKS[ok ? 'ok' : 'fail'];
  const line =
    ok === null
      ? `${ctx.out.style(...CHECK_MARKS.skip)} ${check} not supported`
      : `${ctx.out.style(color, mark)} ${check} ${(ms / 1000).toFixed(1)} s`;
  tell(ctx, detail ? `${line}: ${detail}` : line);
};

/**
 * Runs every conformance check of a provider, one request each, and a failed
 * one once more: a model does not follow a prompt every time.
 *
 * @param {CommandContext} ctx - The command context
 * @param {{ provider: string, model: string | null }} spec - The provider and
 * its model
 * @returns {Promise<void>}
 */
const conform = async (ctx, { provider, model }) => {
  const { acp } = ctx.opts;
  const wanted = CHECKS.filter(check => acp || !check.acpOnly);
  const path = `/providers/${enc(provider)}/${acp ? 'acp/' : ''}conform`;
  const turns = wanted.flatMap(check => check.prompts('')).length;
  const account = ctx.opts.account ?? 'the account a job would get';
  const through = acp
    ? ' through the ACP adapter, outside code that then sees that login'
    : '';
  await ctx.confirm(
    `This runs ${provider} up to ${turns} times${through}, and a failed check once more. It spends tokens of ${account}, and the model runs as the daemon's user, so choose one you would trust as orchestrator. Go on?`
  );
  const client = await ctx.client();
  let pinned;
  if (ctx.opts.account) {
    pinned = await accountId(client, ctx.opts.account);
  }

  const checks = [];
  for (const { id } of wanted) {
    const body = { check: id, model: model ?? undefined, accountId: pinned };
    /** @type {CheckResult} */
    let result = await client.post(path, body);
    let attempts = 1;
    printCheck(ctx, result);
    if (result.ok === false) {
      attempts = 2;
      result = await client.post(path, body);
      printCheck(ctx, result);
    }

    checks.push({ ...result, attempts });
  }

  if (ctx.out.json) {
    ctx.out.result({ provider, model, checks });
  }

  if (checks.some(result => result.ok === false)) {
    throw new CliExit(1);
  }
};

/**
 * Registers `vespiary providers conform`.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} providers - The `providers` command
 * @returns {void}
 */
const registerConform = (io, providers) => {
  const command = providers
    .command('conform')
    .argument(
      '<provider[:model]>',
      'provider id, with a model if you like',
      parseProviderSpec
    )
    .option('--account <account>', `use only this account (${ACCOUNT_REF})`)
    .option('--acp', 'through the ACP adapter, as jobs would run')
    .description(
      'check that a provider works with Vespiary: runs it for real and spends tokens'
    );

  bind(io, clientOptions(command, { yes: true }), conform);
};

/**
 * Says whether jobs use the ACP adapter, and switches it on or off.
 *
 * @param {CommandContext} ctx - The command context
 * @param {string} provider - Whose adapter
 * @param {string | undefined} state - `on`, `off` or nothing to read it
 * @returns {Promise<void>}
 */
const acp = async (ctx, provider, state) => {
  const client = await ctx.client();
  const path = `/providers/${enc(provider)}/acp`;
  if (state) {
    await client.put(path, { enabled: state === 'on' });
  }
  const answer = await client.get(path);

  ctx.out.result(answer, ({ enabled, version, installed }) => {
    ctx.out.line(`ACP adapter for jobs: ${enabled ? 'on' : 'off'}`);
    ctx.out.line(
      installed
        ? `version ${version} is installed on the daemon's node`
        : `version ${version} is not installed on the daemon's node, whose jobs use the CLI (vespiary install acp ${provider})`
    );
  });
};

/**
 * Registers `vespiary providers acp`.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} providers - The `providers` command
 * @returns {void}
 */
const registerAcp = (io, providers) => {
  const command = providers
    .command('acp')
    .argument('<provider>', 'claude')
    .argument('[state]', 'on or off', choice(['on', 'off'], 'state'))
    .description(
      'whether jobs run Claude Code through the ACP adapter; off until turned on'
    );

  bind(io, clientOptions(command), acp);
};

/**
 * Registers what tries a provider out: the conformance checks and the ACP
 * adapter's switch.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} providers - The `providers` command
 * @returns {void}
 */
const registerTrials = (io, providers) => {
  registerConform(io, providers);
  registerAcp(io, providers);
};

/**
 * Registers `vespiary providers`: which agent CLIs this node has, their login
 * state and the roles each can fill.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} program - The root command
 * @returns {void}
 */
export const registerProviderCommands = (io, program) => {
  const providers = program
    .command('providers')
    .description('agent CLIs on this node and what each can do');
  const ls = providers
    .command('ls', { isDefault: true })
    .alias('list')
    .option('--refresh', 'detect again instead of using the cached result')
    .description('list providers: installed, logged in, roles');

  bind(io, clientOptions(ls), async ctx => {
    const client = await ctx.client();
    const body = await client.get('/providers', { refresh: ctx.opts.refresh });

    ctx.out.result(body, data => {
      if (data.node) {
        ctx.out.line(ctx.out.style('dim', `Agent CLIs ${nodeText(data.node)}`));
      }

      ctx.out.table(data.providers, PROVIDER_COLUMNS);

      for (const provider of data.providers) {
        printVerdicts(ctx.out, provider);
      }
    });
  });

  const show = providers
    .command('show')
    .argument('<id>', 'provider id')
    .option('--refresh', 'detect again instead of using the cached result')
    .description('one provider in detail');

  bind(io, clientOptions(show), async (ctx, id) => {
    const client = await ctx.client();
    const provider = await client.get(`/providers/${enc(id)}`, {
      refresh: ctx.opts.refresh,
    });

    ctx.out.result(provider, data => printProvider(ctx.out, data));
  });

  const models = providers
    .command('models')
    .argument('<id>', 'provider id')
    .option('--refresh', 'ask the runtime again instead of using the cache')
    .description('known models or installed local models');

  bind(io, clientOptions(models), async (ctx, id) => {
    const client = await ctx.client();
    const body = await client.get(`/providers/${enc(id)}/models`, {
      refresh: ctx.opts.refresh,
    });

    ctx.out.result(body, data => {
      if (!data.url) {
        ctx.out.table(data.models, [{ key: 'name' }]);
        return;
      }
      ctx.out.line(
        ctx.out.style(
          'dim',
          `${data.provider} at ${data.url} ${data.running ? '(running)' : '(not running)'}`
        )
      );
      ctx.out.table(data.models, MODEL_COLUMNS);
    });
  });

  registerTrials(io, providers);
};
