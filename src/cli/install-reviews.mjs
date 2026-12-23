import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';

import { loadBootstrapConfig } from '#config/bootstrap.mjs';
import { isRoot } from '#core/owners.mjs';
import { modelChanged } from '#integrations/terms.mjs';
import {
  changedTermsMessage,
  deferReviews,
  installVersion,
  receiptVersions,
} from '#services/terms.mjs';
import { openStore } from '#store/index.mjs';
import {
  historicalReviews,
  id,
} from '#store/migrations/062_install_receipts.mjs';
import { settingsConnections, termsFor } from '#web/lib/terms.mjs';

import { createClient } from './client.mjs';
import { ROOT_REQUEST_TIMEOUT_MS } from './constants.mjs';
import { optionPath } from './context.mjs';
import { assertPort, rootConfig } from './root-config.mjs';
import { which } from './system.mjs';
import { installedHome } from './systemd.mjs';

/** Root reads plain fields only. The daemon defers changed terms as it starts,
 * so root leaves its store alone.
 * @param {import('./types.d.ts').CommandContext} ctx - Service installer
 * @param {boolean} system - System unit
 * @returns {Promise<Pick<import('#config/types.d.ts').PlainConfig,'home'|'configFile'|'listen'|'seed'>>} What the units need
 */
export const serviceConfig = async (ctx, system) => {
  const { opts, io } = ctx;
  let home = optionPath(ctx, 'home');
  const configFile = optionPath(ctx, 'config');
  if (isRoot()) {
    const { user } = opts;
    const plain = await rootConfig({ home, configFile, user, env: io.env });
    await assertPort(plain, io.env);
    return plain;
  }
  if (!home && !opts.config && !opts.launchd && !opts.windows) {
    home = await installedHome(system ? 'system' : 'user', io.env);
  }
  const config = await loadBootstrapConfig({ env: io.env, home, configFile });
  if (!opts.print) {
    await readTarget(config.store, [], io.env);
  }
  return config;
};

/** The daemon root names. Its answers are data, and may never come.
 * @param {import('./types.d.ts').CommandContext} ctx - Installer
 */
const rootTarget = async ctx => {
  const { opts, io } = ctx;
  const { env } = io;
  const home = optionPath(ctx, 'home');
  if (opts.url || (!opts.socket && !home && env.VESPIARY_URL)) {
    return ctx.client();
  }
  let socket =
    optionPath(ctx, 'socket') ?? (home ? undefined : env.VESPIARY_SOCKET);
  if (!socket) {
    const plain = await rootConfig({
      home,
      env: { ...env, VESPIARY_SOCKET: undefined },
    });
    ({ socket } = plain);
  }
  return createClient({
    kind: 'socket',
    socket,
    timeoutMs: ROOT_REQUEST_TIMEOUT_MS,
  });
};

/** Resolve an explicit target before falling back to the installed unit.
 * @param {import('./types.d.ts').CommandContext} ctx - Installer or updater
 * @returns {Promise<{client:import('./types.d.ts').Client,home?:string}>} Daemon, and the home whose store may be read
 */
export const installationTarget = async ctx => {
  const { env } = ctx.io;
  if (isRoot()) {
    const client = await rootTarget(ctx);
    return { client };
  }
  if (ctx.opts.socket || ctx.opts.url) {
    const client = await ctx.client();
    return { client };
  }
  let home = optionPath(ctx, 'home');
  if (!home && !env.VESPIARY_SOCKET && !env.VESPIARY_URL) {
    home = await installedHome('user', env);
  }
  let client;
  if (home) {
    const config = await loadBootstrapConfig({
      home,
      env: { ...env, VESPIARY_SOCKET: undefined },
    });
    client = createClient({ kind: 'socket', socket: config.socket });
  } else {
    client = await ctx.client();
  }
  return { client, home };
};

/** @param {ReturnType<typeof openStore>} store - Target, possibly before migration */
const targetVersions = async store => {
  const versions = await receiptVersions(store);
  const migrated = await store.get(
    'SELECT id FROM schema_migrations WHERE id = ?',
    [id]
  );
  if (!migrated) {
    const legacy = await historicalReviews(store);
    for (const [kind, review] of legacy) {
      versions.set(`${kind}:install`, review.version);
    }
  }
  return versions;
};

/** Read before init writes anything, including when the service is stopped.
 * @param {string|undefined} home - Target data directory
 * @param {NodeJS.ProcessEnv} env - Installer environment
 * @param {import('./types.d.ts').InitInput} [input] - Pending store overrides
 * @param {string[]} [installs] - Software selected for upgrade
 */
export const savedReviews = async (home, env, input, installs = []) => {
  const { store: options } = await loadBootstrapConfig({
    home,
    env,
    store: input?.store ?? input?.file?.bootstrap.store,
  });
  return readTarget(
    options,
    input?.installAgents?.map(agent => agent.name) ?? installs,
    env
  );
};

/** Only software with a receipt or a CLI on this computer is an upgrade.
 * @param {Map<string,string>} versions - Saved receipts
 * @param {string[]} kinds - Selected software
 * @param {NodeJS.ProcessEnv} env - Installer environment
 */
export const upgradesOf = async (versions, kinds, env) => {
  // The installers use these directories even when PATH lacks them.
  const PATH = [
    env.PATH ?? '',
    ...['.local', '.opencode'].map(dir =>
      join(env.HOME || homedir(), dir, 'bin')
    ),
  ].join(delimiter);
  const upgrades = [];
  for (const kind of kinds) {
    const binary = await which(kind === 'mlx' ? 'mlx_lm.generate' : kind, {
      PATH,
    });
    if (binary || installVersion(versions, kind)) {
      upgrades.push(kind);
    }
  }
  return upgrades;
};

/** @param {import('#config/types.d.ts').BootstrapConfig['store']} options - Target store
 * @param {string[]} installs - Selected software
 * @param {NodeJS.ProcessEnv} env - Installer environment
 */
const readTarget = async (options, installs, env) => {
  if (options.driver === 'sqlite' && !existsSync(options.url)) {
    return null;
  }
  const store = openStore(options);
  try {
    const schema = await store.get(
      store.driver === 'sqlite'
        ? "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'kv'"
        : "SELECT to_regclass('kv') AS name"
    );
    if (!schema?.name) {
      return null;
    }
    const versions = await targetVersions(store);
    const upgrades = await upgradesOf(versions, installs, env);
    await deferReviews(store, versions, upgrades);
    const accounts = await store.all(
      'SELECT id, provider, label FROM accounts'
    );
    const rows = await store.all('SELECT key, value FROM settings');
    const settings = Object.fromEntries(
      rows.map(row => [
        row.key,
        typeof row.value === 'string' ? JSON.parse(row.value) : row.value,
      ])
    );
    return {
      versions,
      upgrades,
      accounts,
      connections: settingsConnections(settings),
      providers: settings.providers,
    };
  } finally {
    await store.close();
  }
};

/** Resolve the same connection references before and after seeding.
 * @param {import('./types.d.ts').InitInput} input - Requested setup
 * @param {import('#store/types.d.ts').Row[]} accounts - Target accounts
 */
export const initConnections = (input, accounts) => {
  const seed = input.file?.bootstrap.seed;
  const specs = [...input.accounts, ...(seed?.accounts ?? [])];
  return [
    ...input.channels.map(item => ({ kind: item.platform, ref: item.id })),
    ...settingsConnections(input),
    ...settingsConnections(seed?.settings),
    ...specs.map(spec => ({
      kind: String(spec.provider),
      ref: accounts.find(
        row => row.provider === spec.provider && row.label === spec.label
      )?.id,
    })),
  ];
};

/** @param {{kind:string,ref?:string}} connection - Requested connection
 * @param {NonNullable<Awaited<ReturnType<typeof savedReviews>>>} saved - Target
 */
const isSaved = ({ kind, ref }, { accounts, connections }) =>
  accounts.some(item => item.id === ref && item.provider === kind) ||
  connections.some(item => item.kind === kind && item.ref === ref);

/** Without --force a saved section keeps its models.
 * @param {string} kind - Selected service
 * @param {import('./types.d.ts').InitInput} input - Requested setup
 * @param {any} providers - Saved section, if any
 */
const changesModel = (kind, input, providers) =>
  (input.force || !providers) &&
  modelChanged(
    kind,
    input.file?.bootstrap.seed?.settings?.providers,
    providers
  );

/** Replaying an existing connection or updating installed software does
 * not authorize a new version. New connections, first installs and other local
 * models still need explicit consent.
 * @param {import('./types.d.ts').InitInput} input - Requested setup
 * @param {Awaited<ReturnType<typeof savedReviews>>} saved - Target receipts
 * @param {(text:string)=>void} warn - Update notices
 */
export const remainingReviews = (input, saved, warn) => {
  const connections = initConnections(input, saved?.accounts ?? []);
  const kinds = new Set([
    ...connections.map(item => item.kind),
    ...(input.installAgents ?? []).map(agent => agent.name),
  ]);
  if (!saved) {
    return kinds;
  }
  const { versions } = saved;
  for (const kind of kinds) {
    const matches = connections.filter(entry => entry.kind === kind);
    if (
      (!matches.length && !saved.upgrades.includes(kind)) ||
      changesModel(kind, input, saved.providers) ||
      matches.some(entry => !isSaved(entry, saved))
    ) {
      continue;
    }
    const version = installVersion(versions, kind);
    kinds.delete(kind);
    const policy = termsFor(kind);
    if (
      (version && version !== policy.version) ||
      matches.some(
        ({ ref }) => versions.get(`${kind}:${ref}`) !== policy.version
      )
    ) {
      warn(changedTermsMessage(kind));
    }
  }
  return kinds;
};
