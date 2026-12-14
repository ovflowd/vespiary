import { enc } from '../arguments.mjs';
import { bind, clientOptions } from '../context.mjs';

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
 * The logged-in column of a provider row.
 *
 * @param {any} row - The provider
 * @returns {string} The login text
 */
const authCell = row => authText(row.detected?.authenticated);

/** @type {Column[]} */
const PROVIDER_COLUMNS = [
  { key: 'id' },
  { key: 'enabled', format: 'yesNo' },
  { key: 'installed', get: installedCell },
  { key: 'auth', label: 'logged in', get: authCell },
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
    ['logged in', authText(provider.detected?.authenticated)],
    ['detail', provider.detected?.detail ?? ''],
    ['capabilities', capabilities],
    ['credentials', provider.credentialEnv.join(', ') || '-'],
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
  const ls = providers
    .command('ls', { isDefault: true })
    .alias('list')
    .option('--refresh', 'detect again instead of using the cached result')
    .description('list providers: installed, logged in, roles');

  bind(io, clientOptions(ls), async ctx => {
    const client = await ctx.client();
    const body = await client.get('/providers', { refresh: ctx.opts.refresh });

    ctx.out.result(body, data => {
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
};
