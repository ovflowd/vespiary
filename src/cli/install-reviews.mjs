import { existsSync } from 'node:fs';

import { loadBootstrapConfig } from '#config/bootstrap.mjs';
import {
  changedTermsMessage,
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
  return loadBootstrapConfig({
    env: io.env,
    home,
    configFile: optionPath(ctx, 'config'),
  });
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

/** Read before init writes anything, including when the service is stopped.
 * @param {string|undefined} home - Target data directory
 * @param {NodeJS.ProcessEnv} env - Installer environment
 * @param {import('./types.d.ts').InitInput} [input] - Pending store overrides
 */
export const savedReviews = async (home, env, input) => {
  const { store: options } = await loadBootstrapConfig({
    home,
    env,
    store: input?.store ?? input?.file?.bootstrap.store,
  });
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
    const accounts = await store.all(
      'SELECT id, provider, label FROM accounts'
    );
    return { versions, accounts };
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

/** Only reuse connection reviews on the same connection. Defer changed
 * versions to the dashboard and leave the affected software untouched.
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
    const reviews = connections
      .filter(entry => entry.kind === kind)
      .map(({ ref }) => ref && versions.get(`${kind}:${ref}`));
    const version = installVersion(versions, kind);
    if (!version || reviews.some(value => !value)) {
      continue;
    }
    kinds.delete(kind);
    const policy = termsFor(kind);
    if (
      version !== policy.version ||
      reviews.some(value => value !== policy.version)
    ) {
      warn(changedTermsMessage(kind));
      input.installAgents = input.installAgents?.filter(
        agent => agent.name !== kind
      );
    }
  }
  return kinds;
};
