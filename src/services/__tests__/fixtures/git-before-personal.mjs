// What picks a project's Git account and commit profile in Vespiary 0.3.0,
// before people had their own: `listAccounts`, `getAccount` and
// `defaultAccount` of `src/services/git-accounts.mjs`, `listProfiles`,
// `getProfile` and `defaultProfile` of `src/services/git-profiles.mjs` and
// `getMapping` of `src/services/git.mjs`, with their queries unchanged.
import { fromFlag, fromJson } from '#store/columns.mjs';

/** @import { Row, Store } from '#store/types.d.ts' */

/**
 * @param {Row} row - A `git_accounts` row, as that code read it
 * @returns {{ id: any; label: any; host: any; hostType: any; apiUrl: any; method: any; isDefault: boolean; }} The account as the old service showed it.
 */
const toAccount = row => ({
  id: row.id,
  label: row.label,
  host: row.host,
  hostType: row.host_type,
  apiUrl: row.api_url ?? null,
  method: row.method,
  isDefault: fromFlag(row.is_default),
});

/**
 * @param {Row} row - A `git_profiles` row, as that code read it
 * @returns {{ id: any; name: any; userName: any; userEmail: any; hosts: any; isDefault: boolean; }} The profile as the old service showed it.
 */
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
 * @returns {{ listAccounts(): Promise<{ id: any; label: any; host: any; hostType: any; apiUrl: any; method: any; isDefault: boolean; }[]>; getAccount(idOrLabel: string): Promise<{ id: any; label: any; host: any; hostType: any; apiUrl: any; method: any; isDefault: boolean; } | null>; defaultAccount(host: string): Promise<{ id: any; label: any; host: any; hostType: any; apiUrl: any; method: any; isDefault: boolean; } | null>; defaultProfile(host: string | null): Promise<{ profile: { id: any; name: any; userName: any; userEmail: any; hosts: any; isDefault: boolean; }; from: string; } | null>; getMapping(projectId: string): Promise<{ accountId: any; profileId: any; tools: boolean; } | null>; }} The account, profile and mapping reads of the old service.
 */
export const gitBeforePersonal = store => ({
  async listAccounts() {
    const rows = await store.all('SELECT * FROM git_accounts ORDER BY label');

    return rows.map(toAccount);
  },

  /**
   * @param {string} idOrLabel - Its id or label
   * @returns {Promise<{ id: any; label: any; host: any; hostType: any; apiUrl: any; method: any; isDefault: boolean; } | null>} The matching account, or null.
   */
  async getAccount(idOrLabel) {
    const row = await store.get(
      `SELECT * FROM git_accounts WHERE id = ? OR label = ?
    ORDER BY CASE WHEN id = ? THEN 0 ELSE 1 END LIMIT 1`,
      [idOrLabel, idOrLabel, idOrLabel]
    );

    return row ? toAccount(row) : null;
  },

  /**
   * @param {string} host - The host
   * @returns {Promise<{ id: any; label: any; host: any; hostType: any; apiUrl: any; method: any; isDefault: boolean; } | null>} The host's default account, or null.
   */
  async defaultAccount(host) {
    const row = await store.get(
      'SELECT * FROM git_accounts WHERE host = ? AND is_default = 1',
      [host]
    );

    return row ? toAccount(row) : null;
  },

  /**
   * @param {string | null} host - The repository's host, if known
   * @returns {Promise<{ profile: { id: any; name: any; userName: any; userEmail: any; hosts: any; isDefault: boolean; }; from: string; } | null>} The host's default profile and where it came from, if any.
   */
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

  /**
   * @param {string} projectId - The project id
   * @returns {Promise<{ accountId: any; profileId: any; tools: boolean; } | null>} The project's mapping, or null.
   */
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
