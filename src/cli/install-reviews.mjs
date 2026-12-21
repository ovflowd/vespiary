import { existsSync } from 'node:fs';

import { loadBootstrapConfig } from '#config/bootstrap.mjs';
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
import { optionPath } from './context.mjs';
import { installedHome } from './systemd.mjs';

/** @param {import('./types.d.ts').CommandContext} ctx - Service installer
 * @param {boolean} system - System unit
 */
export const serviceConfig = async (ctx, system) => {
  const { opts, io } = ctx;
  let home = optionPath(ctx, 'home');
  if (!home && !opts.config && !opts.launchd && !opts.windows) {
    home = await installedHome(system ? 'system' : 'user', io.env);
  }
  const config = await loadBootstrapConfig({
    env: io.env,
    home,
    configFile: optionPath(ctx, 'config'),
  });
  if (!opts.print) {
    await readTarget(config.store, []);
  }
  return config;
};

/** Resolve an explicit target before falling back to the installed unit.
 * @param {import('./types.d.ts').CommandContext} ctx - Installer or updater
 */
export const installationTarget = async ctx => {
  const { env } = ctx.io;
  if (ctx.opts.socket || ctx.opts.url) {
    const client = await ctx.client();
    return { client };
  }
  let home = optionPath(ctx, 'home');
  if (!home && !env.VESPIARY_SOCKET && !env.VESPIARY_URL) {
    home = await installedHome(
      process.getuid?.() === 0 ? 'system' : 'user',
      env
    );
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
    input?.installAgents?.map(agent => agent.name) ?? installs
  );
};

/** @param {import('#config/types.d.ts').BootstrapConfig['store']} options - Target store
 * @param {string[]} installs - Selected software
 */
const readTarget = async (options, installs) => {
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
    await deferReviews(store, versions, installs);
    const accounts = await store.all(
      'SELECT id, provider, label FROM accounts'
    );
    const settings = await store.all('SELECT key, value FROM settings');
    const connections = settingsConnections(
      Object.fromEntries(
        settings.map(row => [
          row.key,
          typeof row.value === 'string' ? JSON.parse(row.value) : row.value,
        ])
      )
    );
    return { versions, accounts, connections };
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

/** Replaying an existing connection or updating installed software does
 * not authorize a new version. New connections still need explicit consent.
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
      matches.some(
        entry =>
          !entry.ref ||
          (!saved.accounts.some(
            a => a.id === entry.ref && a.provider === kind
          ) &&
            !saved.connections.some(
              c => c.kind === kind && c.ref === entry.ref
            ))
      )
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
