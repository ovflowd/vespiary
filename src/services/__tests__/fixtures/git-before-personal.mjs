// What picks a project's Git account and commit profile in Vespiary 0.3.0,
// before people had their own: `listAccounts`, `getAccount` and
// `defaultAccount` of `src/services/git-accounts.mjs`, `listProfiles`,
// `getProfile` and `defaultProfile` of `src/services/git-profiles.mjs` and
// `getMapping` of `src/services/git.mjs`, with their queries unchanged.
import { fromFlag, fromJson } from '#services/utils.mjs';

/** @import { Row, Store } from '#store/types.d.ts' */

/** @param {Row} row - A `git_accounts` row, as that code read it */
const toAccount = row => ({
  id: row.id,
  label: row.label,
  host: row.host,
  hostType: row.host_type,
  apiUrl: row.api_url ?? null,
  method: row.method,
  isDefault: fromFlag(row.is_default),
});

/** @param {Row} row - A `git_profiles` row, as that code read it */
const toProfile = row => ({
  id: row.id,
  name: row.name,
  userName: row.user_name,
  userEmail: row.user_email,
  hosts: fromJson(row.hosts, []),
  isDefault: fromFlag(row.is_default),
});

/**
 * The old git service over a store.
 *
 * @param {Store} store - The store, migrated to today's schema
 */
export const gitBeforePersonal = store => ({
  async listAccounts() {
    const rows = await store.all('SELECT * FROM git_accounts ORDER BY label');

    return rows.map(toAccount);
  },

  /** @param {string} idOrLabel - Its id or label */
  async getAccount(idOrLabel) {
    const row = await store.get(
      `SELECT * FROM git_accounts WHERE id = ? OR label = ?
    ORDER BY CASE WHEN id = ? THEN 0 ELSE 1 END LIMIT 1`,
      [idOrLabel, idOrLabel, idOrLabel]
    );

    return row ? toAccount(row) : null;
  },

  /** @param {string} host - The host */
  async defaultAccount(host) {
    const row = await store.get(
      'SELECT * FROM git_accounts WHERE host = ? AND is_default = 1',
      [host]
    );

    return row ? toAccount(row) : null;
  },

  /** @param {string | null} host - The repository's host, if known */
  async defaultProfile(host) {
    const rows = await store.all('SELECT * FROM git_profiles ORDER BY name');
    const profiles = rows.map(toProfile);
    const forHost = host
      ? profiles.find(profile => profile.hosts.includes(host))
      : undefined;
    if (forHost) {
      return { profile: forHost, from: 'host-default' };
    }

    const global = profiles.find(profile => profile.isDefault);

    return global ? { profile: global, from: 'default' } : null;
  },

  /** @param {string} projectId - The project id */
  async getMapping(projectId) {
    const row = await store.get(
      'SELECT * FROM git_mappings WHERE project_id = ?',
      [projectId]
    );

    return row
      ? { accountId: row.account_id, profileId: row.profile_id, tools: false }
      : null;
  },
});
