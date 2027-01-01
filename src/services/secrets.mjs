import { z } from 'zod';

import { SECRET_REF } from '#config/constants.mjs';
import { secretPaths } from '#config/settings.mjs';
import { ID_PREFIX } from '#core/constants.mjs';
import { invalid, notFound } from '#core/errors.mjs';
import { newId } from '#core/ids.mjs';
import { createMask } from '#core/mask.mjs';
import { bindOperations } from '#core/operations.mjs';
import { scrubRecord } from '#core/scrub.mjs';
import { parseJsonOrNull } from '#core/text.mjs';
import { parseInput } from '#core/validation.mjs';
import { getAt } from '#core/value-path.mjs';
import { toBuffer } from '#store/columns.mjs';
import { forUpdate, sqlList } from '#store/sql.mjs';

import { SECRET_MAX_BYTES } from './constants.mjs';
import { forgetAccountWindows } from './usage-windows.mjs';

/** @import { Row } from '#store/types.d.ts' */
/** @import { SecretMeta, SecretsService, ServiceDeps, BoundOperations } from './types.d.ts' */

/** @typedef {{ table: string, id: string }} SecretUser - A record's row */

const REF_PREFIX = 'secret:';

/** Leaves out what people stored for themselves: owners neither see nor change it. */
const NOT_PERSONAL =
  "NOT EXISTS (SELECT 1 FROM git_accounts a WHERE a.person_id IS NOT NULL AND a.secret_ref = 'secret:' || secrets.id)";

/**
 * Leaves out what people typed and no host confirmed. Whoever can sign in may
 * store an SSH key or a plain host's token, and a word of their choice would
 * vanish from the diffs and issues that everybody reads.
 */
const CONFIRMED =
  "NOT EXISTS (SELECT 1 FROM git_accounts a WHERE a.person_id IS NOT NULL AND (a.method = 'ssh' OR a.host_type = 'generic') AND a.secret_ref = 'secret:' || secrets.id)";

/** Tables whose records never share a secret they made. */
const OWNERS = ['git_accounts', 'git_profiles', 'file_remotes', 'runner_pools'];

/**
 * Legacy records have only a kind and label to identify their secrets. A signing key or
 * runner environment without a label counts as theirs too, since a removed
 * pool can leave its secret behind.
 */
const LEGACY_RECORD =
  /^(?:git-\S+ git (?:account|profile) .*|file-remote file remote .*|runner-environment runner pool .*|account\.\w+ [^/]+\/.*|settings\.\w+ (?:voice|channels)\..*|(?:git-(?:ssh|gpg)-key|runner-environment) )$/s;

/** What an account forgets once its credential changed. */
export const CREDENTIAL_RESET =
  'credential_revision = credential_revision + 1, last_verified_at = NULL, ' +
  'last_error = NULL, last_error_class = NULL, last_error_at = NULL, ' +
  'cooldown_until = NULL';

const secretValueSchema = z.string().min(1).max(SECRET_MAX_BYTES);

const createSchema = z.strictObject({
  kind: z.string().min(1).max(64).default('generic'),
  label: z.string().max(200).default(''),
  value: secretValueSchema,
});

/**
 * The ref settings and accounts store in place of a secret.
 *
 * @param {string} id - The secret id
 * @returns {string} `secret:<id>`
 */
export const secretRef = id => `${REF_PREFIX}${id}`;

/**
 * Whether a value is a `secret:<id>` ref.
 *
 * @param {unknown} value - The value to test
 * @returns {value is string} True for a secret ref
 */
export const isSecretRef = value =>
  typeof value === 'string' && SECRET_REF.test(value);

/**
 * The secret id a ref points to.
 *
 * @param {string} ref - A `secret:<id>` ref
 * @returns {string} The id
 */
export const refToId = ref => ref.slice(REF_PREFIX.length);

/**
 * New ids carry the origin in the authenticated ref. Both suffixes contain
 * letters outside the Crockford alphabet used for legacy ids. Only use
 * legacy metadata to restrict reuse, never as evidence for automatic deletion.
 *
 * @param {Pick<SecretMeta, 'id' | 'kind' | 'label'>} meta - The secret
 * @returns {boolean} Whether the credential is private to a record
 */
export const isRecordMade = ({ id, kind, label }) =>
  id.endsWith('owned') ||
  (!id.endsWith('manual') && LEGACY_RECORD.test(`${kind} ${label}`));

/**
 * Opens a `secrets` row; the AAD binds the ciphertext to its id.
 *
 * @param {ServiceDeps} deps - The master key
 * @param {Row} row - The row
 * @returns {Buffer} The plaintext
 */
export const decrypt = ({ secrets }, row) =>
  secrets.open(
    {
      nonce: toBuffer(row.nonce),
      ciphertext: toBuffer(row.ciphertext),
      tag: toBuffer(row.tag),
    },
    secretRef(row.id)
  );

/**
 * Builds the metadata of a secret, never its value.
 *
 * @param {ServiceDeps} deps - The master key
 * @param {Row} row - The row
 * @param {string | Buffer} [plaintext] - The value, when already known
 * @returns {SecretMeta} The metadata
 */
const toMeta = (deps, row, plaintext = decrypt(deps, row)) => ({
  id: row.id,
  ref: secretRef(row.id),
  kind: row.kind,
  label: row.label,
  set: true,
  fingerprint: deps.secrets.fingerprint(plaintext),
  createdAt: Number(row.created_at),
  updatedAt: Number(row.updated_at),
});

/**
 * Reads a `secrets` row.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string} id - The secret id
 * @param {string} [only] - A condition it has to meet
 * @returns {Promise<Row>} The row
 */
const getRow = async ({ store }, id, only = 'TRUE') => {
  const row = await store.get(
    `SELECT * FROM secrets WHERE id = ? AND ${only}`,
    [id]
  );

  if (!row) {
    throw notFound(`secret ${id} not found`);
  }

  return row;
};

/**
 * Encrypts and stores a new secret.
 *
 * @param {ServiceDeps} deps - The store, master key and clock
 * @param {{ kind?: string, label?: string, value: string }} input - The
 * plaintext, with a kind and label for people
 * @param {'owned' | 'manual'} [origin] - Who created the secret
 * @returns {Promise<SecretMeta>} The secret's metadata
 */
const create = async (deps, input, origin) => {
  const { kind, label, value } = parseInput(createSchema, input, 'secret');
  // Unlabelled internal signing keys and runner environments are private.
  const privateKey =
    !label &&
    ['runner-environment', 'git-ssh-key', 'git-gpg-key'].includes(kind);
  const id =
    newId(ID_PREFIX.secret) + (origin ?? (privateKey ? 'owned' : 'manual'));
  const now = deps.clock.now();
  const sealed = deps.secrets.seal(value, secretRef(id));

  await deps.store.run(
    'INSERT INTO secrets (id, kind, label, nonce, ciphertext, tag, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    [id, kind, label, sealed.nonce, sealed.ciphertext, sealed.tag, now, now]
  );

  return toMeta(
    deps,
    { id, kind, label, created_at: now, updated_at: now },
    value
  );
};

/**
 * Reads a secret's metadata. A person's own is not found.
 *
 * @param {ServiceDeps} deps - The store and master key
 * @param {string} id - The secret id
 * @returns {Promise<SecretMeta>} The metadata
 */
const get = async (deps, id) => {
  const row = await getRow(deps, id, NOT_PERSONAL);

  return toMeta(deps, row);
};

/**
 * Refuses a secret that a person stored for themselves, as one that is not
 * there, without opening it: a secret of another master key can still go.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string} id - The secret id
 * @returns {Promise<void>}
 */
const assertNotPersonal = async (deps, id) => {
  await getRow(deps, id, NOT_PERSONAL);
};

/**
 * Every record that refers to a secret.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string} id - The secret id
 * @returns {Promise<SecretUser[]>} The records
 */
const usersOf = async ({ store }, id) => {
  const ref = secretRef(id);
  const owners = OWNERS.map(
    table =>
      `UNION ALL SELECT '${table}' AS source, id, NULL AS payload FROM ${table} WHERE secret_ref = ?`
  );
  const rows = await store.all(
    `SELECT 'accounts' AS source, id, NULL AS payload FROM accounts WHERE secret_id = ?
     ${owners.join(' ')}
     UNION ALL SELECT 'settings' AS source, key AS id, CAST(value AS TEXT) AS payload FROM settings WHERE CAST(value AS TEXT) LIKE ?`,
    [id, ...OWNERS.map(() => ref), `%"${ref}"%`]
  );

  return rows
    .filter(row => {
      if (row.source !== 'settings') {
        return true;
      }

      const value = parseJsonOrNull(row.payload);
      // Keep a possible reference if the stored section is unreadable.
      if (value === null) {
        return true;
      }

      return secretPaths(row.id, value).some(
        path => getAt(value, path) === ref
      );
    })
    .map(row => ({ table: String(row.source), id: String(row.id) }));
};

/**
 * Whether a record other than its user refers to a secret.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string} id - The secret id
 * @param {SecretUser} [user] - The record that is about to stop using it
 * @returns {Promise<boolean>} True while another one needs it
 */
const isShared = async (deps, id, user) => {
  const users = await usersOf(deps, id);

  return users.some(
    other => other.table !== user?.table || other.id !== user.id
  );
};

/**
 * Refuses a reference to a secret a record keeps for itself: it would be sent
 * to another host than it was entered for.
 *
 * @param {ServiceDeps} deps - The store and master key
 * @param {string} ref - The secret a setting or an account is to refer to
 * @returns {Promise<void>}
 */
const assertUnowned = async (deps, ref) => {
  const meta = await get(deps, refToId(ref));
  const users = await usersOf(deps, meta.id);

  if (isRecordMade(meta) || users.some(({ table }) => OWNERS.includes(table))) {
    throw invalid(
      `${ref} belongs to ${meta.label || meta.kind}: enter the credential itself, or store it again with vespiary secrets add`
    );
  }
};

/**
 * Stores a plaintext value and returns its ref, or passes an existing ref
 * through after checking it exists and no other record owns it.
 *
 * @param {ServiceDeps} deps - The store, master key and clock
 * @param {string} value - A plaintext or a `secret:<id>` ref
 * @param {{ kind?: string, label?: string }} [meta] - Kind and label for a
 * new secret
 * @returns {Promise<string>} The ref
 */
const toRef = async (deps, value, meta = {}) => {
  if (isSecretRef(value)) {
    await assertUnowned(deps, value);

    return value;
  }

  const created = await create(deps, { ...meta, value }, 'owned');

  return created.ref;
};

/**
 * Lists every secret's metadata but that of people's own, oldest first.
 *
 * @param {ServiceDeps} deps - The store and master key
 * @returns {Promise<SecretMeta[]>} The metadata
 */
const list = async deps => {
  const rows = await deps.store.all(
    `SELECT * FROM secrets WHERE ${NOT_PERSONAL} ORDER BY created_at ASC`
  );

  return rows.map(row => toMeta(deps, row));
};

/**
 * Replaces a secret's value, keeping its id and ref. Accounts that use it
 * start over with the new one, so a refusal of the old one holds no job.
 *
 * @param {ServiceDeps} deps - The store, transactor, master key and clock
 * @param {string} id - The secret id
 * @param {string} value - The new plaintext
 * @returns {Promise<SecretMeta>} The updated metadata
 */
const update = async (deps, id, value) => {
  const parsed = parseInput(secretValueSchema, value, 'secret value');
  const sealed = deps.secrets.seal(parsed, secretRef(id));
  const now = deps.clock.now();

  return deps.tx.run(async () => {
    // Accounts first: every other writer locks them before their secret.
    const accounts = await deps.store.all(
      `UPDATE accounts SET ${CREDENTIAL_RESET} WHERE secret_id = ? RETURNING id`,
      [id]
    );
    const row = await getRow(deps, id);
    await deps.store.run(
      'UPDATE secrets SET nonce = ?, ciphertext = ?, tag = ?, updated_at = ? WHERE id = ?',
      [sealed.nonce, sealed.ciphertext, sealed.tag, now, id]
    );
    for (const account of accounts) {
      await forgetAccountWindows(deps, account.id);
    }

    return toMeta(deps, { ...row, updated_at: now }, parsed);
  });
};

/**
 * Deletes a secret; refs that named it stop resolving.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string} id - The secret id
 * @returns {Promise<void>}
 */
const remove = async ({ store }, id) => {
  const result = await store.run('DELETE FROM secrets WHERE id = ?', [id]);

  if (result.changes === 0) {
    throw notFound(`secret ${id} not found`);
  }
};

/**
 * Gives a record another credential. A secret something else refers to keeps
 * its value, and the new one is stored apart, as it is when the old one was
 * deleted. Runs inside the transaction that saves the ref on the record.
 *
 * @param {ServiceDeps} deps - The store, master key and clock
 * @param {string | null} ref - The ref the record holds, if any
 * @param {{ user: SecretUser, kind: string, label: string, value: string }} next
 * - The record, and its new credential
 * @returns {Promise<string>} The ref the record must hold now
 */
const replace = async (deps, ref, { user, ...next }) => {
  if (ref) {
    const id = refToId(ref);
    // Another server may detach the other user right now: wait for it, or the
    // old secret stays without a user.
    const stored = await deps.store.get(
      `SELECT id, kind, label FROM secrets WHERE id = ?${forUpdate(deps.store)}`,
      [id]
    );
    const shared = await isShared(deps, id, user);

    if (
      stored &&
      !shared &&
      (user.table !== 'accounts' ||
        isRecordMade({ id, kind: stored.kind, label: stored.label }))
    ) {
      await update(deps, id, next.value);

      return ref;
    }
  }

  const created = await create(deps, next, 'owned');

  return created.ref;
};

/**
 * Deletes a secret a record made once its last user detaches. An id from
 * before 0.3.0 does not say who made the secret, but the records in `OWNERS`
 * never took one a person added. Runs inside the transaction that detaches
 * the record.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string} id - The secret id
 * @param {SecretUser} [user] - The record that no longer uses it
 * @returns {Promise<void>}
 */
const release = async (deps, id, user) => {
  if (id.endsWith('manual')) {
    return;
  }

  // When two servers detach the last two users at once, the second waits here
  // and then sees that the first one is gone.
  await deps.store.get(
    `SELECT id FROM secrets WHERE id = ?${forUpdate(deps.store)}`,
    [id]
  );

  if (!id.endsWith('owned') && !(user && OWNERS.includes(user.table))) {
    return;
  }

  const shared = await isShared(deps, id, user);

  if (!shared) {
    await deps.store.run('DELETE FROM secrets WHERE id = ?', [id]);
  }
};

/**
 * In-process only: the plaintext of a secret.
 *
 * @param {ServiceDeps} deps - The store and master key
 * @param {string} id - The secret id
 * @returns {Promise<string>} The plaintext
 */
const reveal = async (deps, id) => {
  const row = await getRow(deps, id);

  return decrypt(deps, row).toString('utf8');
};

/**
 * In-process only: the plaintexts of several secrets, read with one query.
 *
 * @param {ServiceDeps} deps - The store and master key
 * @param {string[]} ids - The secret ids
 * @returns {Promise<Map<string, string>>} The plaintexts by id, without those
 * that are missing or that this master key does not open
 */
const revealAll = async (deps, ids) => {
  /** @type {Map<string, string>} */
  const values = new Map();
  if (!ids.length) {
    return values;
  }

  const rows = await deps.store.all(
    `SELECT id, nonce, ciphertext, tag FROM secrets WHERE id IN ${sqlList(ids)}`,
    ids
  );
  for (const row of rows) {
    try {
      values.set(row.id, decrypt(deps, row).toString('utf8'));
    } catch {
      // Whoever needs this one hears of it from `reveal`.
    }
  }

  return values;
};

/**
 * In-process only: resolves a `secret:<id>` ref to its plaintext; null and
 * undefined pass through.
 *
 * @param {ServiceDeps} deps - The store and master key
 * @param {string | null | undefined} ref - The ref
 * @returns {Promise<string | null>} The plaintext, or null
 */
const resolve = async (deps, ref) => {
  if (ref === null || ref === undefined) {
    return null;
  }

  if (!isSecretRef(ref)) {
    throw invalid('not a secret reference');
  }

  return reveal(deps, refToId(ref));
};

/**
 * Every stored credential to mask, and the tokens inside those kept as JSON.
 *
 * @param {ServiceDeps} deps - Encrypted secret storage
 * @returns {Promise<Set<string>>} The plaintexts
 */
const storedValues = async deps => {
  const rows = await deps.store.all(
    `SELECT id, nonce, ciphertext, tag FROM secrets WHERE ${CONFIRMED}`
  );
  /** @type {Set<string>} */
  const credentials = new Set();
  for (const row of rows) {
    const value = decrypt(deps, row).toString('utf8');
    credentials.add(value);
    const fields = parseJsonOrNull(value);
    for (const key of [
      'accessToken',
      'refreshToken',
      'clientSecret',
      'token',
      'password',
    ]) {
      if (typeof fields?.[key] === 'string') {
        credentials.add(fields[key]);
      }
    }
  }
  return credentials;
};

/**
 * Scrub remote data using configured credentials before caching it.
 * @template T
 * @param {ServiceDeps} deps - Encrypted secret storage
 * @param {T} data - Decoded remote record
 * @param {string} activeToken - The current grant, which may be ephemeral
 * @returns {Promise<T>} Sanitized data
 */
const scrubWithKnownSecrets = async (deps, data, activeToken) => {
  const credentials = await storedValues(deps);

  return scrubRecord(data, activeToken, ...credentials);
};

/**
 * Masks stored credentials and known tokens in source code, which
 * `scrubWithKnownSecrets` would rewrite.
 *
 * @param {ServiceDeps} deps - Encrypted secret storage
 * @returns {Promise<(text: string) => string>} Masks one text
 */
const masker = async deps => {
  const credentials = await storedValues(deps);

  return createMask([...credentials]);
};

/**
 * Whether this master key opens every stored secret: one entered again under
 * another key says nothing about the rest.
 *
 * @param {ServiceDeps} deps - The store and master key
 * @returns {Promise<boolean>} True also when nothing is stored
 */
const opens = async deps => {
  const rows = await deps.store.all('SELECT * FROM secrets');
  try {
    for (const row of rows) {
      decrypt(deps, row);
    }

    return true;
  } catch {
    return false;
  }
};

/**
 * Encrypted secret storage. Plaintext only leaves through `reveal`, `revealAll`
 * and `resolve`, which are for in-process use (executor, messaging adapters);
 * nothing that serves HTTP or MCP may return their result.
 *
 * @param {ServiceDeps} deps - The store, master key and clock
 * @returns {BoundOperations<{ create: typeof create, toRef: typeof toRef,
 * assertUnowned: typeof assertUnowned, list: typeof list, get: typeof get,
 * assertNotPersonal: typeof assertNotPersonal, usersOf: typeof usersOf,
 * update: typeof update, remove:
 * typeof remove, replace: typeof replace, release: typeof release, reveal:
 * typeof reveal, revealAll: typeof revealAll, resolve: typeof resolve, opens: typeof opens,
 * scrubWithKnownSecrets: typeof scrubWithKnownSecrets, masker: typeof masker
 * }>}
 * The secret operations bound to these dependencies.
 */
export const createSecretsService = deps =>
  bindOperations(deps, {
    create,
    toRef,
    assertUnowned,
    list,
    get,
    assertNotPersonal,
    usersOf,
    update,
    remove,
    replace,
    release,
    reveal,
    revealAll,
    resolve,
    opens,
    scrubWithKnownSecrets,
    masker,
  });
