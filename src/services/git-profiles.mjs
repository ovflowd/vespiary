import { ID_PREFIX } from '#core/constants.mjs';
import { conflict, invalid, notFound } from '#core/errors.mjs';
import { newId } from '#core/ids.mjs';

import { getAccount } from './git-accounts.mjs';
import {
  sshPublicKey,
  profileCreate,
  profileUpdate,
  toProfile,
  changed,
  findRow,
  clearDefaults,
} from './git-records.mjs';
import { refToId } from './secrets.mjs';
import { parseInput, toFlag, toJson } from './utils.mjs';

/** @import { Row, SqlValue } from '#store/types.d.ts' */
/**
 * @import {
 *   GitAccountRecord,
 *   GitCheck,
 *   GitMapping,
 *   GitProfileRecord,
 * } from '#git/types.d.ts'
 */
/** @import { SecretsService, ServiceDeps } from './types.d.ts' */

/**
 * Lists the profiles, by name.
 *
 * @param {ServiceDeps} deps - The store
 * @returns {Promise<GitProfileRecord[]>} The profiles
 */
export const listProfiles = async ({ store }) => {
  const rows = await store.all('SELECT * FROM git_profiles ORDER BY name');

  return rows.map(toProfile);
};

/**
 * Reads a profile by id or name.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string} idOrName - Its id or name
 * @returns {Promise<GitProfileRecord>} The profile
 */
export const getProfile = async (deps, idOrName) => {
  const row = await findRow(deps, 'git_profiles', idOrName);
  if (!row) {
    throw notFound(`git profile ${idOrName} not found`);
  }

  return toProfile(row);
};

/**
 * The profile a host defaults to, else the global default.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string | null} host - The repository's host, if known
 * @returns {Promise<{ profile: GitProfileRecord, from: 'host-default' | 'default' } | null>}
 * The profile and why it applies
 */
export const defaultProfile = async (deps, host) => {
  const profiles = await listProfiles(deps);
  const forHost = host
    ? profiles.find(profile => profile.hosts.includes(host))
    : undefined;
  if (forHost) {
    return { profile: forHost, from: 'host-default' };
  }

  const global = profiles.find(profile => profile.isDefault);

  return global ? { profile: global, from: 'default' } : null;
};

/**
 * Checks a referenced account exists.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string | null | undefined} accountId - The account, if any
 * @returns {Promise<string | null | undefined>} Its id
 */
export const accountRef = async (deps, accountId) => {
  if (!accountId) {
    return accountId;
  }

  const account = await getAccount(deps, accountId);

  return account.id;
};

/**
 * Adds a profile; a private key goes to the secrets table.
 *
 * @param {ServiceDeps & { secretsService: SecretsService }} deps - The store,
 * transactor, clock and secrets
 * @param {import('zod').input<typeof profileCreate>} input - The profile
 * @returns {Promise<GitProfileRecord>} The profile
 */
export const createProfile = async (deps, input) => {
  const data = parseInput(profileCreate, input, 'git profile');
  const existing = await findRow(deps, 'git_profiles', data.name);
  if (existing) {
    throw conflict(`git profile ${data.name} already exists`);
  }

  if (data.signing === 'ssh' || data.signing === 'signer') {
    parseInput(sshPublicKey, data.publicKey, 'public key');
  }

  const accountId = await accountRef(deps, data.accountId);
  const id = newId(ID_PREFIX.gitProfile);
  const now = deps.clock.now();
  await deps.tx.run(async () => {
    let secretRef = null;
    if (data.secret && (data.signing === 'ssh' || data.signing === 'gpg')) {
      const secret = await deps.secretsService.create({
        kind: `git-${data.signing}-key`,
        label: `git profile ${data.name}`,
        value: data.secret,
      });
      secretRef = secret.ref;
    }

    await deps.store.run(
      `INSERT INTO git_profiles (id, name, user_name, user_email, signing, public_key, key_id, secret_ref,
         signer_socket, account_id, github_user, hosts, is_default, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        data.name,
        data.userName,
        data.userEmail,
        data.signing,
        data.signing === 'none' ? null : data.publicKey,
        data.signing === 'gpg' ? (data.keyId?.toUpperCase() ?? null) : null,
        secretRef,
        data.signing === 'signer' ? data.signerSocket : null,
        accountId ?? null,
        data.githubUser,
        toJson(data.hosts),
        toFlag(data.isDefault),
        now,
        now,
      ]
    );
    if (data.isDefault) {
      await clearDefaults(deps, 'git_profiles', { id });
    }

    await changed(deps, 'profile', id);
  });

  return getProfile(deps, id);
};

/**
 * Changes a profile's identity, defaults or the account or GitHub user it is
 * checked with.
 * Its key does not change: make a new profile for a new key.
 *
 * @param {ServiceDeps} deps - The store, transactor and clock
 * @param {string} idOrName - The profile
 * @param {import('zod').input<typeof profileUpdate>} patch - What changes
 * @returns {Promise<GitProfileRecord>} The profile
 */
export const updateProfile = async (deps, idOrName, patch) => {
  const data = parseInput(profileUpdate, patch, 'git profile change');
  const profile = await getProfile(deps, idOrName);
  const accountId = await accountRef(deps, data.accountId);
  if (data.signerSocket !== undefined && profile.signing !== 'signer') {
    throw invalid('only signer profiles have a signer socket');
  }

  /** @type {Record<string, SqlValue | undefined>} */
  const columns = {
    name: data.name,
    user_name: data.userName,
    user_email: data.userEmail,
    signer_socket: data.signerSocket,
    account_id: accountId,
    github_user: data.githubUser,
    hosts: data.hosts === undefined ? undefined : toJson(data.hosts),
    is_default:
      data.isDefault === undefined ? undefined : toFlag(data.isDefault),
    // Another email, account or GitHub user makes the last check stale.
    last_check:
      data.userEmail === undefined &&
      data.accountId === undefined &&
      data.githubUser === undefined
        ? undefined
        : null,
  };
  const set = Object.entries(columns).filter(
    ([, value]) => value !== undefined
  );
  await deps.tx.run(async () => {
    await deps.store.run(
      `UPDATE git_profiles SET ${[...set.map(([key]) => `${key} = ?`), 'updated_at = ?'].join(', ')} WHERE id = ?`,
      [
        ...set.map(([, value]) => /** @type {SqlValue} */ (value)),
        deps.clock.now(),
        profile.id,
      ]
    );
    if (data.isDefault) {
      await clearDefaults(deps, 'git_profiles', profile);
    }

    await changed(deps, 'profile', profile.id);
  });

  return getProfile(deps, profile.id);
};

/**
 * Stores the result of a profile's check.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string} id - The profile
 * @param {GitCheck} check - The check
 * @returns {Promise<void>}
 */
export const recordProfileCheck = async (deps, id, check) => {
  await deps.tx.run(async () => {
    await deps.store.run(
      'UPDATE git_profiles SET last_check = ? WHERE id = ?',
      [toJson(check), id]
    );
    await changed(deps, 'profile', id);
  });
};

/**
 * Removes a profile and its key. Refused while a mapping uses it.
 *
 * @param {ServiceDeps & { secretsService: SecretsService }} deps - The store,
 * transactor and secrets
 * @param {string} idOrName - The profile
 * @returns {Promise<void>}
 */
export const removeProfile = async (deps, idOrName) => {
  const profile = await getProfile(deps, idOrName);
  const used = await deps.store.get(
    'SELECT COUNT(*) AS n FROM git_mappings WHERE profile_id = ?',
    [profile.id]
  );
  if (Number(used?.n) > 0) {
    throw conflict(
      `git profile ${profile.name} is used by ${used?.n} mappings`
    );
  }

  await deps.tx.run(async () => {
    await deps.store.run('DELETE FROM git_profiles WHERE id = ?', [profile.id]);
    await changed(deps, 'profile', profile.id);
  });
  if (profile.secretRef) {
    await deps.secretsService.remove(refToId(profile.secretRef));
  }
};
