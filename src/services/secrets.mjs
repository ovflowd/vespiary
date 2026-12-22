import { z } from 'zod';

import { SECRET_REF } from '#config/constants.mjs';
import { ID_PREFIX } from '#core/constants.mjs';
import { invalid, notFound } from '#core/errors.mjs';
import { newId } from '#core/ids.mjs';
import { scrubRecord } from '#core/scrub.mjs';
import { parseJsonOrNull } from '#core/text.mjs';

import { SECRET_MAX_BYTES } from './constants.mjs';
import { bindOperations, parseInput, toBuffer } from './utils.mjs';

/** @import { Row } from '#store/types.d.ts' */
/** @import { SecretMeta, SecretsService, ServiceDeps } from './types.d.ts' */

const REF_PREFIX = 'secret:';

/** Kinds of the secrets records keep for themselves. */
const OWNED_KIND =
  /^(?:git-.*|file-remote|runner-environment|account\..*|settings\..*)$/;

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
 * Whether a record made a secret of this kind for itself.
 *
 * @param {string} kind - The secret's kind
 * @returns {boolean} False for one a person added
 */
export const isOwned = kind => OWNED_KIND.test(kind);

/**
 * Refuses a reference to a secret a record keeps for itself: it would be sent
 * to another host than it was entered for, and deleted with its new user.
 *
 * @param {SecretMeta} meta - The secret a setting or an account refers to
 * @returns {void}
 */
export const assertUnowned = ({ ref, kind, label }) => {
  if (isOwned(kind)) {
    throw invalid(
      `${ref} belongs to ${label || kind}: enter the credential itself, or store it again with vespiary secrets add`
    );
  }
};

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
 * @returns {Promise<Row>} The row
 */
const getRow = async ({ store }, id) => {
  const row = await store.get('SELECT * FROM secrets WHERE id = ?', [id]);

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
 * @returns {Promise<SecretMeta>} The secret's metadata
 */
const create = async (deps, input) => {
  const { kind, label, value } = parseInput(createSchema, input, 'secret');
  const id = newId(ID_PREFIX.secret);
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
 * Reads a secret's metadata.
 *
 * @param {ServiceDeps} deps - The store and master key
 * @param {string} id - The secret id
 * @returns {Promise<SecretMeta>} The metadata
 */
const get = async (deps, id) => {
  const row = await getRow(deps, id);

  return toMeta(deps, row);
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
    const secret = await get(deps, refToId(value));

    assertUnowned(secret);

    return value;
  }

  const created = await create(deps, { ...meta, value });

  return created.ref;
};

/**
 * Lists every secret's metadata, oldest first.
 *
 * @param {ServiceDeps} deps - The store and master key
 * @returns {Promise<SecretMeta[]>} The metadata
 */
const list = async deps => {
  const rows = await deps.store.all(
    'SELECT * FROM secrets ORDER BY created_at ASC'
  );

  return rows.map(row => toMeta(deps, row));
};

/**
 * Replaces a secret's value, keeping its id and ref.
 *
 * @param {ServiceDeps} deps - The store, master key and clock
 * @param {string} id - The secret id
 * @param {string} value - The new plaintext
 * @returns {Promise<SecretMeta>} The updated metadata
 */
const update = async (deps, id, value) => {
  const parsed = parseInput(secretValueSchema, value, 'secret value');
  const row = await getRow(deps, id);
  const sealed = deps.secrets.seal(parsed, secretRef(id));
  const now = deps.clock.now();

  await deps.store.run(
    'UPDATE secrets SET nonce = ?, ciphertext = ?, tag = ?, updated_at = ? WHERE id = ?',
    [sealed.nonce, sealed.ciphertext, sealed.tag, now, id]
  );

  return toMeta(deps, { ...row, updated_at: now }, parsed);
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
 * Scrub remote data using configured credentials before caching it.
 * @template T
 * @param {ServiceDeps} deps - Encrypted secret storage
 * @param {T} data - Decoded remote record
 * @param {string} activeToken - The current grant, which may be ephemeral
 * @returns {Promise<T>} Sanitized data
 */
const scrubWithKnownSecrets = async (deps, data, activeToken) => {
  const rows = await deps.store.all(
    'SELECT id, nonce, ciphertext, tag FROM secrets'
  );
  const credentials = new Set([activeToken]);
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
  return scrubRecord(data, ...credentials);
};

/**
 * Encrypted secret storage. Plaintext only leaves through `reveal` and
 * `resolve`, which are for in-process use (executor, messaging adapters);
 * nothing that serves HTTP or MCP may return their result.
 *
 * @param {ServiceDeps} deps - The store, master key and clock
 * @returns The secrets service
 */
export const createSecretsService = deps =>
  bindOperations(deps, {
    create,
    toRef,
    list,
    get,
    update,
    remove,
    reveal,
    resolve,
    scrubWithKnownSecrets,
  });
