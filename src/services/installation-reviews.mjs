import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';

import { which } from '#cli/system.mjs';
import { loadBootstrapConfig } from '#config/bootstrap.mjs';
import { pathExistsSync } from '#core/file-entry.mjs';
import {
  deferReviews,
  installVersion,
  receiptVersions,
} from '#services/terms.mjs';
import { openStore } from '#store/index.mjs';
import {
  historicalReviews,
  id,
} from '#store/migrations/062_install_receipts.mjs';
import { settingsConnections } from '#web/lib/terms.mjs';

/** @import { InitInput } from '#cli/types.d.ts' */
/** @import { BootstrapConfig } from '#config/types.d.ts' */
/** @import { Row } from '#store/types.d.ts' */

/** @param {ReturnType<typeof openStore>} store - Target, possibly before migration
 * @returns {Promise<Map<string, string>>} Accepted versions by receipt key,
 * including pre-migration reviews. */
export const targetVersions = async store => {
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
 * @param {InitInput} [input] - Pending store overrides
 * @param {string[]} [installs] - Software selected for upgrade
 * @returns {ReturnType<typeof readTarget>} What the configured store holds, or
 * null before it exists.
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
 * @returns {Promise<string[]>} The selected kinds already present on this
 * computer.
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

/** @param {BootstrapConfig['store']} options - Target store
 * @param {string[]} installs - Selected software
 * @param {NodeJS.ProcessEnv} env - Installer environment
 * @returns {Promise<{ versions: Map<string, string>, upgrades: string[],
 * accounts: Row[], connections: { kind: string,
 * ref: string }[], providers: any } | null>} Receipts, upgrades and connections
 * of an initialized store, otherwise null.
 */
export const readTarget = async (options, installs, env) => {
  if (options.driver === 'sqlite' && !pathExistsSync(options.url)) {
    return null;
  }
  // A daemon on the same database may keep what `deferReviews` changes.
  const store = openStore({ ...options, cache: false, announce: true });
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
