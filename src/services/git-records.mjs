import { z } from 'zod';

import { scrubRecord } from '#core/scrub.mjs';
import { ACCOUNT_METHODS, HOST_TYPES, SIGNING_KINDS } from '#git/constants.mjs';
import { fromFlag, fromJson, num } from '#store/columns.mjs';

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
 * Whose accounts and profiles an operation sees: one person's, or without one
 * Vespiary's own. Nothing sees both, so nobody gets a person's by accident.
 * A project's own accounts are Vespiary's, and seen only with its id.
 *
 * @typedef {ServiceDeps & { personId?: string, projectId?: string }} GitScope
 */

/** What every read of an account or profile asks, with `ownerOf`. */
export const OWNED = "COALESCE(person_id, '') = ?";

/**
 * @param {GitScope} deps - Whose accounts and profiles
 * @returns {string} The value of `OWNED`
 */
export const ownerOf = ({ personId }) => personId ?? '';

/**
 * What a read of one account also asks, with the id of the project it is for,
 * or '': a project's token is for that project only.
 */
export const FOR_PROJECT = "COALESCE(project_id, '') IN ('', ?)";

/** `OWNED` for the accounts that are no one project's. */
export const SHARED = `${OWNED} AND project_id IS NULL`;

/**
 * A label or name as the table keeps it. It is unique there, so a person's
 * carries their id: nobody learns what somebody else calls theirs.
 *
 * @param {GitScope} deps - Whose it is
 * @param {string} name - The label or name
 * @returns {string} The stored one
 */
export const storedName = ({ personId }, name) =>
  personId ? `${personId}/${name}` : name;

/**
 * @param {Row} row - An account or profile
 * @param {string} name - Its stored label or name
 * @returns {string} The one its owner gave it
 */
const shownName = ({ person_id: personId, project_id: projectId }, name) => {
  const owner = personId ?? projectId;

  return owner ? name.slice(owner.length + 1) : name;
};

/**
 * What the secret of an account is called where owners list secrets.
 *
 * @param {Pick<GitAccountRecord, 'label' | 'personId'>} account - The account
 * @returns {string} The label
 */
export const secretLabel = ({ label: name, personId }) =>
  personId ? `git account of ${personId}` : `git account ${name}`;

/** A host name with an optional port, lower case. */
export const hostName = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[a-z0-9][a-z0-9.-]*(:\d{1,5})?$/, 'a host name such as github.com')
  .refine(host => Number(host.split(':')[1] ?? 0) <= 65535, 'invalid port');

export const label = z.string().trim().min(1).max(64);
export const apiUrl = z.url({ protocol: /^https?$/ }).max(500);
export const sshPublicKey = z
  .string()
  .trim()
  .regex(
    /^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp\d+|sk-ssh-ed25519@openssh\.com|sk-ecdsa-sha2-nistp256@openssh\.com) [A-Za-z0-9+/=]+( .*)?$/,
    'an SSH public key line'
  );

const accountFields = {
  label,
  host: hostName,
  hostType: z.enum(HOST_TYPES),
  apiUrl: apiUrl.nullable().default(null),
  method: z.enum(ACCOUNT_METHODS),
  username: z.string().trim().min(1).max(100).nullable().default(null),
  appId: z.string().trim().min(1).max(100).nullable().default(null),
  clientId: z.string().trim().min(1).max(200).nullable().default(null),
  publicKey: sshPublicKey.nullable().default(null),
  secret: z.string().min(1).max(32_768).nullable().default(null),
  expiresAt: z.number().int().positive().nullable().default(null),
  isDefault: z.boolean().default(false),
};

export const accountCreate = z
  .strictObject(accountFields)
  .refine(value => value.method !== 'github-app' || value.appId, {
    message: 'a GitHub App account needs its app id',
    path: ['appId'],
  })
  .refine(
    value => value.method !== 'github-app' || value.hostType === 'github',
    {
      message: 'GitHub App accounts are for GitHub hosts',
      path: ['method'],
    }
  )
  .refine(value => value.secret !== null, {
    message: 'the account needs its secret (token, private key)',
    path: ['secret'],
  });

export const accountUpdate = z.strictObject({
  label: label.optional(),
  apiUrl: apiUrl.nullable().optional(),
  username: z.string().trim().min(1).max(100).nullable().optional(),
  clientId: z.string().trim().min(1).max(200).nullable().optional(),
  secret: z.string().min(1).max(32_768).optional(),
  expiresAt: z.number().int().positive().nullable().optional(),
  isDefault: z.boolean().optional(),
});

export const email = z.email().max(254);

/**
 * A GitHub username: letters, digits and hyphens, not leading with one. An
 * Enterprise Managed User's login (`handle_shortcode`) is refused: GitHub
 * shows such users only to members of their enterprise, so a check without a
 * token cannot find them.
 */
export const githubUser = z
  .string()
  .trim()
  .regex(
    /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/,
    'a GitHub username: letters, digits and hyphens (an Enterprise Managed User, whose login has an underscore, cannot be checked without a token)'
  );

const profileFields = {
  name: label,
  userName: z.string().trim().min(1).max(200),
  userEmail: email,
  signing: z.enum(SIGNING_KINDS).default('none'),
  publicKey: z.string().trim().min(1).max(16_384).nullable().default(null),
  keyId: z
    .string()
    .trim()
    .regex(/^[0-9A-F]{16,40}$/i, 'an OpenPGP key id or fingerprint')
    .nullable()
    .default(null),
  secret: z.string().min(1).max(32_768).nullable().default(null),
  signerSocket: z
    .string()
    .startsWith('/', 'an absolute path')
    .nullable()
    .default(null),
  accountId: z.string().min(1).max(100).nullable().default(null),
  githubUser: githubUser.nullable().default(null),
  hosts: z.array(hostName).max(32).default([]),
  isDefault: z.boolean().default(false),
};

export const profileCreate = z
  .strictObject(profileFields)
  .refine(
    value =>
      value.signing === 'none' ||
      value.signing === 'signer' ||
      (value.secret && value.publicKey),
    {
      message: 'ssh and gpg signing need a key (generate or import one)',
      path: ['secret'],
    }
  )
  .refine(value => value.signing !== 'signer' || value.publicKey, {
    message:
      'signer profiles need the public key `vespiary signer setup` printed',
    path: ['publicKey'],
  })
  .refine(value => value.signing !== 'gpg' || value.keyId, {
    message: 'gpg profiles need the key fingerprint',
    path: ['keyId'],
  });

export const profileUpdate = z.strictObject({
  expectedUpdatedAt: z.number().int().optional(),
  replacement: profileCreate.optional(),
  name: label.optional(),
  userName: profileFields.userName.optional(),
  userEmail: email.optional(),
  signerSocket: z
    .string()
    .startsWith('/', 'an absolute path')
    .nullable()
    .optional(),
  accountId: z.string().min(1).max(100).nullable().optional(),
  githubUser: githubUser.nullable().optional(),
  hosts: z.array(hostName).max(32).optional(),
  isDefault: z.boolean().optional(),
});

export const mappingSet = z.strictObject({
  accountId: z.string().min(1).max(100).nullable().default(null),
  profileId: z.string().min(1).max(100).nullable().default(null),
  tools: z.boolean().default(false),
});

export const CHECK_VERSION = 1;

/**
 * Unversioned checks can contain opaque credentials in any host-provided field.
 *
 * @param {unknown} raw - Stored check
 * @returns {GitCheck | null} Public check fields
 */
const readCheck = raw => {
  const stored = fromJson(raw, null);
  if (
    !stored ||
    !['ok', 'warn', 'fail', 'info'].includes(stored.status) ||
    !Number.isFinite(stored.at)
  ) {
    return null;
  }
  const { version, ...check } = stored;
  if (version !== CHECK_VERSION) {
    return { status: check.status, at: check.at, detail: 're-run check' };
  }
  return scrubRecord(check);
};

/** Maps the check and connection fields shared by accounts and profiles.
 * @param {Row} row - Stored Git account or profile
 * @returns {{ createdAt: number, updatedAt: number, connectionRevision?:
 * number, connection?: any, lastCheck: GitCheck | null }} Check result,
 * connection metadata and timestamps.
 */
const storedCheckState = row => ({
  lastCheck: readCheck(row.last_check),
  ...(row.connection
    ? { connection: fromJson(row.connection, undefined) }
    : {}),
  ...(row.connection_revision
    ? { connectionRevision: Number(row.connection_revision) }
    : {}),
  createdAt: Number(row.created_at),
  updatedAt: Number(row.updated_at),
});

/**
 * Maps a `git_accounts` row, with its secret ref for in-process use.
 *
 * @param {Row} row - The row
 * @returns {GitAccountRecord} The account
 */
export const toAccount = row => ({
  id: row.id,
  label: shownName(row, row.label),
  host: row.host,
  hostType: row.host_type,
  apiUrl: row.api_url ?? null,
  method: row.method,
  username: row.username ?? null,
  appId: row.app_id ?? null,
  clientId: row.client_id ?? null,
  publicKey: row.public_key ?? null,
  hasSecret: Boolean(row.secret_ref),
  secretRef: row.secret_ref ?? null,
  isDefault: fromFlag(row.is_default),
  expiresAt: num(row.expires_at),
  ...storedCheckState(row),
  ...(row.project_id ? { projectId: row.project_id } : {}),
  ...(row.person_id
    ? {
        personId: row.person_id,
        personDefault: fromFlag(row.person_default),
        emails: fromJson(row.emails, []),
      }
    : {}),
});

/**
 * Maps a `git_profiles` row, with its secret ref for in-process use.
 *
 * @param {Row} row - The row
 * @returns {GitProfileRecord} The profile
 */
export const toProfile = row => ({
  id: row.id,
  name: shownName(row, row.name),
  userName: row.user_name,
  userEmail: row.user_email,
  signing: row.signing,
  publicKey: row.public_key ?? null,
  keyId: row.key_id ?? null,
  signerSocket: row.signer_socket ?? null,
  hasKey: Boolean(row.secret_ref),
  secretRef: row.secret_ref ?? null,
  accountId: row.account_id ?? null,
  githubUser: row.github_user ?? null,
  hosts: fromJson(row.hosts, []),
  isDefault: fromFlag(row.is_default),
  ...storedCheckState(row),
  ...(row.person_id
    ? {
        personId: row.person_id,
        personDefault: fromFlag(row.person_default),
      }
    : {}),
});

/**
 * Maps a `git_mappings` row.
 *
 * @param {Row} row - The row
 * @returns {GitMapping} The mapping
 */
export const toMapping = row => ({
  projectId: row.project_id,
  accountId: row.account_id ?? null,
  profileId: row.profile_id ?? null,
  tools: fromFlag(row.tools),
  updatedAt: Number(row.updated_at),
  ...(row.projects_account_id
    ? { projectsAccountId: row.projects_account_id }
    : {}),
});

/**
 * What an API caller may see of an account or profile: never the secret ref.
 *
 * @template {{ secretRef: string | null }} T
 * @param {T} record - The record
 * @returns {Omit<T, 'secretRef' | 'connectionRevision'>} The record without its secret ref
 */
export const publicView = record => {
  const {
    secretRef: _secretRef,
    connectionRevision: _revision,
    ...rest
  } = /** @type {T & {connectionRevision?:number}} */ (record);

  return rest;
};

/**
 * Appends `git.updated` inside the caller's transaction.
 *
 * @param {ServiceDeps} deps - The transactor
 * @param {string} kind - `account`, `profile` or `mapping`
 * @param {string} id - What changed
 * @returns {Promise<void>}
 */
export const changed = async ({ tx }, kind, id) => {
  await tx.append('git.updated', { kind: `git-${kind}`, id }, { kind, id });
};

/**
 * Reads an account by id or unique label.
 *
 * @param {GitScope} deps - The store, and whose account
 * @param {string} idOrLabel - Its id or label
 * @param {string} [lock] - What `forReference` appends inside a transaction
 * @returns {Promise<Row | undefined>} The row
 */
export const findAccountRow = (deps, idOrLabel, lock = '') =>
  deps.store.get(
    `SELECT * FROM git_accounts
    WHERE (id = ? OR label = ?) AND ${OWNED} AND ${FOR_PROJECT}
    ORDER BY CASE WHEN id = ? THEN 0 ELSE 1 END LIMIT 1${lock}`,
    [
      idOrLabel,
      storedName(deps, idOrLabel),
      ownerOf(deps),
      deps.projectId ?? '',
      idOrLabel,
    ]
  );

/**
 * Reads an account by its id alone.
 *
 * @param {GitScope} deps - The store, and whose account
 * @param {string} id - Its id
 * @returns {Promise<Row | undefined>} The row
 */
export const findAccountById = (deps, id) =>
  deps.store.get(
    `SELECT * FROM git_accounts WHERE id = ? AND ${OWNED} AND ${FOR_PROJECT}`,
    [id, ownerOf(deps), deps.projectId ?? '']
  );

/**
 * Makes one of two changes that each set a default wait for the other, so that
 * `clearDefaults` sees every default there is. Call it first in the transaction,
 * before a row of the table is locked. SQLite runs one transaction at a time.
 *
 * @param {ServiceDeps} deps - The store
 * @param {'git_accounts' | 'git_profiles'} table - The table
 * @param {boolean | undefined} isDefault - Whether the change sets a default
 * @returns {Promise<void>}
 */
export const lockDefaults = async ({ store }, table, isDefault) => {
  if (isDefault && store.driver === 'postgres') {
    await store.get('SELECT pg_advisory_xact_lock(hashtext(?))', [
      `vespiary.defaults:${table}`,
    ]);
  }
};

/**
 * Clears the default flag of the others when one becomes the default: one
 * default per host for accounts, one global default for profiles. Holds because
 * of `lockDefaults` at the start of the transaction. Only rows that are one now:
 * the others may be locked by whoever removes their person.
 *
 * @param {ServiceDeps} deps - The store
 * @param {'git_accounts' | 'git_profiles'} table - The table
 * @param {{ id: string, host?: string }} keep - The new default
 * @returns {Promise<void>}
 */
export const clearDefaults = async ({ store }, table, keep) => {
  if (table === 'git_accounts') {
    await store.run(
      'UPDATE git_accounts SET is_default = 0 WHERE is_default = 1 AND host = ? AND id != ?',
      [keep.host ?? '', keep.id]
    );

    return;
  }

  await store.run(
    'UPDATE git_profiles SET is_default = 0, updated_at = updated_at + 1 WHERE is_default = 1 AND id != ?',
    [keep.id]
  );
};
