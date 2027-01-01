import { ID_PREFIX } from '#core/constants.mjs';
import { conflict, invalid, notFound } from '#core/errors.mjs';
import { newId } from '#core/ids.mjs';
import { scrubRecord } from '#core/scrub.mjs';
import { parseInput } from '#core/validation.mjs';
import { toFlag, toJson } from '#store/columns.mjs';
import { forReference, forUpdate } from '#store/sql.mjs';

import { assertNotPersonal, sameAddress } from './git-addresses.mjs';
import {
  findAccountRow,
  OWNED,
  ownerOf,
  storedName,
  sshPublicKey,
  profileCreate,
  profileUpdate,
  toProfile,
  changed,
  clearDefaults,
  lockDefaults,
  CHECK_VERSION,
} from './git-records.mjs';
import { refToId } from './secrets.mjs';

/** @import { input, output } from 'zod' */
/** @import { Row, SqlValue } from '#store/types.d.ts' */
/**
 * @import {
 *   GitAccountRecord,
 *   GitCheck,
 *   GitMapping,
 *   GitProfileRecord,
 * } from '#git/types.d.ts'
 */
/** @import { GitScope } from './git-records.mjs' */
/** @import { SecretsService } from './types.d.ts' */

/**
 * Lists Vespiary's profiles, or a person's, by name.
 *
 * @param {GitScope} deps - The store, and whose profiles
 * @returns {Promise<GitProfileRecord[]>} The profiles
 */
export const listProfiles = async deps => {
  const rows = await deps.store.all(
    `SELECT * FROM git_profiles WHERE ${OWNED} ORDER BY name`,
    [ownerOf(deps)]
  );

  return rows.map(toProfile);
};

/**
 * Reads a profile by id.
 *
 * @param {GitScope} deps - The store
 * @param {string} id - Its id
 * @param {string} [lock] - What `forUpdate` or `forReference` appends inside a
 * transaction
 * @returns {Promise<GitProfileRecord>} The profile
 */
export const getProfile = async (deps, id, lock = '') => {
  const row = await deps.store.get(
    `SELECT * FROM git_profiles WHERE id = ? AND ${OWNED}${lock}`,
    [id, ownerOf(deps)]
  );
  if (!row) {
    throw notFound(`git profile ${id} not found`);
  }

  return toProfile(row);
};

/**
 * The profile a host defaults to, else the global default.
 *
 * @param {GitScope} deps - The store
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
 * Checks a referenced account exists, and keeps it until the caller's
 * transaction, which writes the reference, ends.
 *
 * @param {GitScope} deps - The store, and the project whose own accounts count
 * @param {string | null | undefined} accountId - The account, if any
 * @returns {Promise<string | null | undefined>} Its id
 */
export const accountRef = async (deps, accountId) => {
  if (!accountId) {
    return accountId;
  }

  const account = await findAccountRow(
    deps,
    accountId,
    forReference(deps.store)
  );
  if (!account) {
    throw notFound(`git account ${accountId} not found`);
  }

  return String(account.id);
};

/**
 * Stores a held key inside the profile transaction.
 *
 * @param {SecretsService} secrets - The secret store
 * @param {output<typeof profileCreate>} data - Validated profile
 * @returns {Promise<string | null>} The encrypted key reference
 */
const storeKey = async (secrets, data) => {
  let secretRef = null;
  if (data.secret && (data.signing === 'ssh' || data.signing === 'gpg')) {
    const secret = await secrets.create(
      {
        kind: `git-${data.signing}-key`,
        label: `git profile ${data.name}`,
        value: data.secret,
      },
      'owned'
    );
    secretRef = secret.ref;
  }

  return secretRef;
};

/**
 * Adds a profile; a private key goes to the secrets table.
 *
 * @param {GitScope & { secretsService: SecretsService }} deps - The store,
 * transactor, clock and secrets
 * @param {input<typeof profileCreate>} input - The profile
 * @param {string | null} [by] - The person who adds it, in their own session
 * @returns {Promise<GitProfileRecord>} The profile
 */
export const createProfile = async (deps, input, by) => {
  const data = parseInput(profileCreate, input, 'git profile');
  if (!deps.personId) {
    await assertNotPersonal(deps, data.userEmail, by);
  }
  const name = storedName(deps, data.name);
  const existing = await deps.store.get(
    'SELECT id FROM git_profiles WHERE name = ? OR id = ?',
    [name, name]
  );
  if (existing) {
    throw conflict(`git profile ${data.name} already exists`);
  }

  if (data.signing === 'ssh' || data.signing === 'signer') {
    parseInput(sshPublicKey, data.publicKey, 'public key');
  }

  const id = newId(ID_PREFIX.gitProfile);
  const now = deps.clock.now();
  await deps.tx.run(async () => {
    await lockDefaults(deps, 'git_profiles', data.isDefault);
    const accountId = await accountRef(deps, data.accountId);
    const secretRef = await storeKey(deps.secretsService, data);
    await deps.store.run(
      `INSERT INTO git_profiles (id, name, user_name, user_email, signing, public_key, key_id, secret_ref,
         signer_socket, account_id, github_user, hosts, is_default, created_at, updated_at, person_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        name,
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
        deps.personId ?? null,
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
 * Keeps the last check until one of its inputs changes.
 *
 * @param {GitProfileRecord} profile - Existing profile
 * @param {output<typeof profileUpdate>} data - Validated changes
 * @param {string | null | undefined} accountId - Resolved account
 * @returns {Record<string, SqlValue | undefined>} Columns to update
 */
const profileColumns = (profile, data, accountId) => {
  return {
    name: data.name,
    user_name: data.userName,
    user_email: data.userEmail,
    signer_socket: data.signerSocket,
    account_id: accountId,
    github_user: data.githubUser,
    hosts: data.hosts === undefined ? undefined : toJson(data.hosts),
    is_default:
      data.isDefault === undefined ? undefined : toFlag(data.isDefault),
    last_check:
      data.replacement ||
      (data.userEmail !== undefined && data.userEmail !== profile.userEmail) ||
      (accountId !== undefined && accountId !== profile.accountId) ||
      (data.githubUser !== undefined &&
        data.githubUser !== profile.githubUser) ||
      (data.hosts && toJson(data.hosts) !== toJson(profile.hosts))
        ? null
        : undefined,
  };
};

/**
 * Replaces key material only when new signing options were prepared.
 *
 * @param {GitScope & { secretsService: SecretsService }} deps - Store and secrets
 * @param {string} id - The profile
 * @param {input<typeof profileUpdate>} patch - What changes
 * @param {string | null} [by] - The person who changes it, in their own session
 * @returns {Promise<GitProfileRecord>} The profile
 */
export const updateProfile = async (deps, id, patch, by) => {
  const data = parseInput(profileUpdate, patch, 'git profile change');
  const profile = await getProfile(deps, id);
  // An address that is there already stays, whoever it belongs to.
  if (data.userEmail && !sameAddress(data.userEmail, profile.userEmail)) {
    await assertNotPersonal(deps, data.userEmail, by);
  }
  const key = data.replacement;
  if (key && (key.signing === 'ssh' || key.signing === 'signer')) {
    parseInput(sshPublicKey, key.publicKey, 'public key');
  }
  if (!key && data.signerSocket !== undefined && profile.signing !== 'signer') {
    throw invalid('only signer profiles have a signer socket');
  }

  await deps.tx.run(async () => {
    await lockDefaults(deps, 'git_profiles', data.isDefault);
    const accountId = await accountRef(deps, data.accountId);
    const columns = profileColumns(profile, data, accountId);
    if (key) {
      columns.signing = key.signing;
      columns.public_key = key.signing === 'none' ? null : key.publicKey;
      columns.key_id = key.signing === 'gpg' ? key.keyId?.toUpperCase() : null;
      columns.signer_socket =
        key.signing === 'signer' ? key.signerSocket : null;
      columns.secret_ref = await storeKey(deps.secretsService, key);
    }
    const set = Object.entries(columns).filter(
      ([, value]) => value !== undefined
    );
    const result = await deps.store.run(
      `UPDATE git_profiles SET ${[...set.map(([column]) => `${column} = ?`), 'updated_at = ?'].join(', ')} WHERE id = ? AND updated_at = ?`,
      [
        ...set.map(([, value]) => /** @type {SqlValue} */ (value)),
        Math.max(deps.clock.now(), profile.updatedAt + 1),
        profile.id,
        data.expectedUpdatedAt ?? profile.updatedAt,
      ]
    );
    if (!result.changes) {
      await getProfile(deps, id);
      throw conflict('Git profile changed. Reload it and retry your edit.');
    }
    if (data.isDefault) {
      await clearDefaults(deps, 'git_profiles', profile);
    }

    if (key && profile.secretRef) {
      await deps.secretsService.release(refToId(profile.secretRef), {
        table: 'git_profiles',
        id: profile.id,
      });
    }
    await changed(deps, 'profile', profile.id);
  });

  return getProfile(deps, profile.id);
};

/**
 * Stores the result of a profile's check.
 *
 * @param {GitScope} deps - The store
 * @param {string} id - The profile
 * @param {number} updatedAt - Version checked
 * @param {GitCheck} check - The check
 * @returns {Promise<void>}
 */
export const recordProfileCheck = async (deps, id, updatedAt, check) => {
  await deps.tx.run(async () => {
    const result = await deps.store.run(
      'UPDATE git_profiles SET last_check = ? WHERE id = ? AND updated_at = ?',
      [toJson({ ...scrubRecord(check), version: CHECK_VERSION }), id, updatedAt]
    );
    if (result.changes) {
      await changed(deps, 'profile', id);
    } else {
      await getProfile(deps, id);
    }
  });
};

/**
 * Removes a profile and its key. Refused while a mapping uses it. None can use
 * a person's, so none keeps it.
 *
 * @param {GitScope & { secretsService: SecretsService }} deps - The store,
 * transactor and secrets
 * @param {string} id - The profile
 * @returns {Promise<void>}
 */
export const removeProfile = async (deps, id) => {
  await deps.tx.run(async () => {
    // Row FOR UPDATE: a mapping that takes the profile meanwhile is counted,
    // or finds it gone.
    const profile = await getProfile(deps, id, forUpdate(deps.store));

    if (profile.personId) {
      // 0.3 lists people's names too, and lets owners choose one.
      await deps.store.run(
        'UPDATE git_mappings SET profile_id = NULL WHERE profile_id = ?',
        [id]
      );
    }

    const used = await deps.store.get(
      'SELECT COUNT(*) AS n FROM git_mappings WHERE profile_id = ?',
      [profile.id]
    );
    if (Number(used?.n) > 0) {
      throw conflict(
        `git profile ${profile.name} is used by ${used?.n} mappings`
      );
    }

    await deps.store.run('DELETE FROM git_profiles WHERE id = ?', [profile.id]);
    if (profile.secretRef) {
      await deps.secretsService.release(refToId(profile.secretRef), {
        table: 'git_profiles',
        id: profile.id,
      });
    }
    await changed(deps, 'profile', profile.id);
  });
};
