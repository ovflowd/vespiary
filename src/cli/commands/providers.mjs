import { PROVIDER_IDS } from '#config/constants.mjs';
import { jobCapacityText } from '#executor/capacity.mjs';

import { choice, enc } from '../arguments.mjs';
import { bind, clientOptions } from '../context.mjs';
import { CliExit } from '../prompts.mjs';

/** @import { Command } from 'commander' */
/** @import { Column, Io, Output } from '../types.d.ts' */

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
  for (const kind of ['live', 'offline']) {
    for (const result of Object.values(provider.conformance?.[kind] ?? {})) {
      const row = /** @type {any} */ (result);
      out.line(
        `  ${provider.id} ${kind} ${row.role} ${row.ok ? '✓' : row.reason} (${row.date.slice(0, 10)}, v${row.version})`
      );
    }
  }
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
  { key: 'tools' },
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
  registerConform(io, providers);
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
};

/**
 * @param {Io} io - Streams
 * @param {Command} providers - CLI group
 */
function registerConform(io, providers) {
  const command = providers
    .command('conform')
    .argument(
      '<provider>',
      'provider id or all',
      choice([...PROVIDER_IDS, 'all'], 'provider')
    )
    .option(
      '--role <role>',
      'job, orchestrator or both',
      choice(['job', 'orchestrator', 'both'], 'role'),
      'both'
    )
    .option('--live', 'use the configured account (may incur charges)')
    .description(
      'run the offline provider contract or live sandbox acceptance'
    );
  bind(io, clientOptions(command), async (ctx, id) => {
    const client = await ctx.client();
    const results = [];
    if (ctx.opts.live && !ctx.out.json) {
      ctx.out.warn('Live checks use account quota and may incur charges.');
    }
    for (const provider of id === 'all' ? PROVIDER_IDS : [id]) {
      const body = await client.post(`/providers/${enc(provider)}/conform`, {
        role: ctx.opts.role,
        live: Boolean(ctx.opts.live),
      });
      results.push(...body.results);
    }
    ctx.out.result(results, rows =>
      ctx.out.table(rows, [
        { key: 'provider' },
        { key: 'role' },
        { key: 'live' },
        { key: 'ok' },
        { key: 'reason' },
      ])
    );
    if (results.some(row => !row.ok)) {
      throw new CliExit(1);
    }
  });
}
