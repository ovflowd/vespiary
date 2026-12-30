import { z } from 'zod';

import { ID_PREFIX } from '#core/constants.mjs';
import { conflict, invalid, notFound } from '#core/errors.mjs';
import { newId } from '#core/ids.mjs';
import { bindOperations } from '#core/operations.mjs';
import { parseInput } from '#core/validation.mjs';
import { rootProblem } from '#sources/names.mjs';
import { fromJson, toJson } from '#store/columns.mjs';
import { forUpdate } from '#store/sql.mjs';

import { decrypt, refToId } from './secrets.mjs';

/** @import { Row, SqlValue } from '#store/types.d.ts' */
/** @import { FileRemote, HostKey, RemoteCredentials } from '#sources/types.d.ts' */
/** @import { FileRemotesDeps, BoundOperations } from './types.d.ts' */

const remoteName = z
  .string()
  .regex(
    /^[a-z0-9][a-z0-9._-]{0,62}$/,
    'lower-case letters, digits, ., - and _ (max 63)'
  );

// A DNS name, IPv4 or IPv6 literal. Never starting with '-', which ssh and
// smbclient could read as an option.
export const host = z
  .string()
  .min(1)
  .max(253)
  .regex(
    /^(?:[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?|[0-9A-Fa-f:.]+)$/,
    'not a host name or address'
  );

export const user = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9_.$][A-Za-z0-9_.$@-]*$/, 'not a user name');

// oxlint-disable-next-line no-control-regex
const SHARE_NAME = /^[^\\/\u0000-\u001f"<>|:*?]+$/u;

const share = z.string().min(1).max(80).regex(SHARE_NAME, 'not a share name');

const domain = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, 'not a domain');

const root = z
  .string()
  .min(1)
  .max(1024)
  .refine(value => rootProblem(value) === null, 'not a safe folder');

const privateKey = z
  .string()
  .min(1)
  .max(16_384)
  .refine(value => /PRIVATE KEY-----/.test(value), 'not a private key');

const password = z.string().min(1).max(1024);

const credentialFields = {
  privateKey: privateKey.optional(),
  password: password.optional(),
};

const common = {
  name: remoteName,
  host,
  port: z.number().int().min(1).max(65_535).nullable().optional(),
  user,
  root: root.optional(),
  labels: z.array(z.string().min(1).max(64)).max(32).optional(),
  ...credentialFields,
};

export const createSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('sftp'), ...common }),
  z.strictObject({ kind: z.literal('scp'), ...common }),
  z.strictObject({
    kind: z.literal('smb'),
    ...common,
    share,
    domain: domain.nullable().optional(),
    protection: z.enum(['encrypt', 'sign']).optional(),
  }),
]);

export const updateSchema = z.strictObject({
  host: host.optional(),
  port: z.number().int().min(1).max(65_535).nullable().optional(),
  user: user.optional(),
  root: root.optional(),
  share: share.optional(),
  domain: domain.nullable().optional(),
  protection: z.enum(['encrypt', 'sign']).optional(),
  labels: z.array(z.string().min(1).max(64)).max(32).optional(),
  ...credentialFields,
});

const hostKeySchema = z.strictObject({
  type: z.string().min(1).max(64),
  key: z.string().regex(/^[A-Za-z0-9+/]+={0,2}$/, 'not a base64 key'),
  fingerprint: z.string().min(1).max(128),
});

/**
 * Maps a `file_remotes` row; the secret stays out.
 *
 * @param {Row} row - The row
 * @returns {FileRemote} The remote
 */
const toRemote = row => ({
  id: row.id,
  kind: row.kind,
  name: row.name,
  host: row.host,
  port: row.port === null || row.port === undefined ? null : Number(row.port),
  user: row.username,
  share: row.share ?? null,
  domain: row.domain ?? null,
  root: row.root,
  protection: row.protection,
  hostKey: fromJson(row.host_key, null),
  auth: row.auth,
  hasSecret: Boolean(row.secret_ref),
  labels: fromJson(row.labels, []),
  createdAt: Number(row.created_at),
  updatedAt: Number(row.updated_at),
});

/**
 * Appends a `source.updated` event naming the remote.
 *
 * @param {FileRemotesDeps} deps - The transactor
 * @param {string} id - The remote id
 * @param {string} change - What changed
 * @returns {Promise<void>}
 */
const changed = async ({ tx }, id, change) => {
  await tx.append(
    'source.updated',
    { kind: 'file-remote', id },
    { remoteId: id, change }
  );
};

/**
 * The credentials of a create or update, checked against the kind: Samba
 * takes a password; SSH kinds a private key or a password, not both.
 *
 * @param {string} kind - The remote kind
 * @param {{ privateKey?: string, password?: string }} data - The input
 * @param {boolean} required - Whether one must be given
 * @returns {{ auth: 'key' | 'password', value: string } | null} What to
 * store, or null when none was given
 */
const credentialsOf = (kind, data, required) => {
  if (data.privateKey && data.password) {
    throw invalid('give a private key or a password, not both');
  }

  if (kind === 'smb' && data.privateKey) {
    throw invalid('a Samba share takes a password, not a key');
  }

  if (data.privateKey) {
    return {
      auth: 'key',
      value: JSON.stringify({ privateKey: data.privateKey }),
    };
  }

  if (data.password) {
    return {
      auth: 'password',
      value: JSON.stringify({ password: data.password }),
    };
  }

  if (required) {
    throw invalid(
      kind === 'smb'
        ? 'a Samba remote needs a password'
        : 'an SSH remote needs a private key or a password'
    );
  }

  return null;
};

/**
 * Lists every file remote, by name.
 *
 * @param {FileRemotesDeps} deps - The store
 * @returns {Promise<FileRemote[]>} The remotes
 */
const list = async ({ store }) => {
  const rows = await store.all('SELECT * FROM file_remotes ORDER BY name');

  return rows.map(toRemote);
};

/**
 * Reads a remote's row by id or name.
 *
 * @param {FileRemotesDeps} deps - The store
 * @param {string} idOrName - The id or name
 * @param {string} [lock] - What `forUpdate` gives, inside a transaction
 * @returns {Promise<Row>} The row
 */
const getRow = async ({ store }, idOrName, lock = '') => {
  const row = await store.get(
    `SELECT * FROM file_remotes WHERE id = ? OR name = ?${lock}`,
    [idOrName, idOrName]
  );

  if (!row) {
    throw notFound(`file remote ${idOrName} not found`);
  }

  return row;
};

/**
 * Reads a remote by id or name.
 *
 * @param {FileRemotesDeps} deps - The store
 * @param {string} idOrName - The id or name
 * @returns {Promise<FileRemote>} The remote
 */
const get = async (deps, idOrName) => {
  const row = await getRow(deps, idOrName);

  return toRemote(row);
};

/**
 * Adds a file remote. Its secret goes into the secrets store; an SSH remote
 * starts without a pinned host key, and can't be used until one is pinned.
 *
 * @param {FileRemotesDeps} deps - The store, transactor, clock and secrets
 * @param {z.input<typeof createSchema>} input - The remote
 * @returns {Promise<FileRemote>} The remote
 */
const create = async (deps, input) => {
  const { store, tx, clock } = deps;
  const data = parseInput(createSchema, input, 'file remote');
  const credentials = credentialsOf(data.kind, data, true);
  const id = newId(ID_PREFIX.fileRemote);
  const taken = await store.get('SELECT id FROM file_remotes WHERE name = ?', [
    data.name,
  ]);

  if (taken) {
    throw conflict(`file remote ${data.name} already exists`);
  }

  const secret = await deps.secretsService.create(
    {
      kind: 'file-remote',
      label: `file remote ${data.name}`,
      value: credentials?.value ?? '{}',
    },
    'owned'
  );
  const smb = data.kind === 'smb' ? data : null;

  await tx.run(async () => {
    const now = clock.now();

    await store.run(
      `INSERT INTO file_remotes (id, kind, name, host, port, username, share, domain, root, protection, auth,
         secret_ref, host_key, labels, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)`,
      [
        id,
        data.kind,
        data.name,
        data.host,
        data.port ?? null,
        data.user,
        smb?.share ?? null,
        smb?.domain ?? null,
        data.root ?? '.',
        smb?.protection ?? 'encrypt',
        credentials?.auth ?? 'password',
        secret.ref,
        toJson(data.labels ?? []),
        now,
        now,
      ]
    );
    await changed(deps, id, 'created');
  });

  return get(deps, id);
};

/**
 * Whether an update points a remote at another server. The default port
 * written out is still the same one.
 *
 * @param {z.output<typeof updateSchema>} data - The validated update
 * @param {FileRemote} current - The remote before
 * @returns {boolean} True for a new host or port
 */
const movesServer = (data, current) => {
  const { host: to = current.host, port = current.port } = data;
  const standard = current.kind === 'smb' ? 445 : 22;

  return (
    to !== current.host || (port ?? standard) !== (current.port ?? standard)
  );
};

/**
 * The columns an update writes. A new host or port drops the pinned key,
 * which belonged to the old server.
 *
 * @param {z.output<typeof updateSchema>} data - The validated update
 * @param {FileRemote} current - The remote before
 * @returns {[string, SqlValue][]} Column and value pairs
 */
const changedColumns = (data, current) => {
  /** @type {Record<string, SqlValue | undefined>} */
  const columns = {
    host: data.host,
    port: data.port,
    username: data.user,
    root: data.root,
    share: current.kind === 'smb' ? data.share : undefined,
    domain: current.kind === 'smb' ? data.domain : undefined,
    protection: current.kind === 'smb' ? data.protection : undefined,
    labels: data.labels === undefined ? undefined : toJson(data.labels),
    host_key: movesServer(data, current) ? null : undefined,
  };

  return /** @type {[string, SqlValue][]} */ (
    Object.entries(columns).filter(([, value]) => value !== undefined)
  );
};

/**
 * Changes a remote's fields or credential.
 *
 * @param {FileRemotesDeps} deps - The store, transactor, clock and secrets
 * @param {string} idOrName - The id or name
 * @param {z.input<typeof updateSchema>} patch - The fields to change
 * @returns {Promise<FileRemote>} The remote
 */
const update = async (deps, idOrName, patch) => {
  const data = parseInput(updateSchema, patch, 'file remote update');
  const id = await deps.tx.run(async () => {
    const row = await getRow(deps, idOrName, forUpdate(deps.store));
    const current = toRemote(row);
    const credentials = credentialsOf(current.kind, data, false);

    // The stored credential must never reach a server it was not entered for.
    if (!credentials && movesServer(data, current)) {
      const needed =
        current.kind === 'smb' ? 'password' : 'private key or password';

      throw invalid(
        `file remote ${current.name}: enter its ${needed} again to use it with a new host or port`
      );
    }

    const columns = changedColumns(data, current);

    if (credentials) {
      const ref = await deps.secretsService.replace(row.secret_ref ?? null, {
        user: { table: 'file_remotes', id: current.id },
        kind: 'file-remote',
        label: `file remote ${current.name}`,
        value: credentials.value,
      });
      columns.push(['auth', credentials.auth], ['secret_ref', ref]);
    }

    await deps.store.run(
      `UPDATE file_remotes SET ${[...columns.map(([column]) => `${column} = ?`), 'updated_at = ?'].join(', ')} WHERE id = ?`,
      [...columns.map(([, value]) => value), deps.clock.now(), current.id]
    );
    await changed(deps, current.id, 'updated');

    return current.id;
  });

  return get(deps, id);
};

/**
 * Pins the host key an admin confirmed, replacing any earlier pin.
 *
 * @param {FileRemotesDeps} deps - The store, transactor and clock
 * @param {string} idOrName - The id or name
 * @param {{ key: HostKey, by: string | null }} pin - The key and who
 * confirmed it
 * @returns {Promise<FileRemote>} The remote
 */
const pin = async (deps, idOrName, { key, by }) => {
  const parsed = parseInput(hostKeySchema, key, 'host key');
  const current = await get(deps, idOrName);

  if (current.kind === 'smb') {
    throw invalid('Samba remotes have no SSH host key');
  }

  await deps.tx.run(async () => {
    const now = deps.clock.now();

    await deps.store.run(
      'UPDATE file_remotes SET host_key = ?, updated_at = ? WHERE id = ?',
      [toJson({ ...parsed, pinnedAt: now, pinnedBy: by }), now, current.id]
    );
    await changed(deps, current.id, 'pinned');
  });

  return get(deps, current.id);
};

/**
 * In-process only: a remote with its private key or password. One statement
 * reads both, or a move in between would pair the old server with the new
 * server's credential.
 *
 * @param {FileRemotesDeps} deps - The store and master key
 * @param {string} idOrName - The id or name
 * @returns {Promise<{ remote: FileRemote, credentials: RemoteCredentials }>}
 * The remote and its credentials
 */
const getWithCredentials = async (deps, idOrName) => {
  const row = await deps.store.get(
    `SELECT r.*, s.id AS secret_id, s.nonce, s.ciphertext, s.tag
     FROM file_remotes r LEFT JOIN secrets s ON r.secret_ref = 'secret:' || s.id
     WHERE r.id = ? OR r.name = ?`,
    [idOrName, idOrName]
  );

  if (!row) {
    throw notFound(`file remote ${idOrName} not found`);
  }

  if (!row.secret_id) {
    throw notFound(`file remote ${row.name}: its credential is missing`);
  }

  const text = decrypt(deps, { ...row, id: row.secret_id }).toString('utf8');

  return { remote: toRemote(row), credentials: fromJson(text, {}) };
};

/**
 * The names of the projects that use a remote.
 *
 * @param {FileRemotesDeps} deps - The store
 * @param {string} id - The remote id
 * @returns {Promise<string[]>} Project names
 */
const usedBy = async ({ store }, id) => {
  const rows = await store.all(
    'SELECT name FROM projects WHERE remote_id = ? ORDER BY name',
    [id]
  );

  return rows.map(row => String(row.name));
};

/**
 * Deletes a remote, and its secret if nothing else uses it. Refused while a
 * project uses the remote.
 *
 * @param {FileRemotesDeps} deps - The store, transactor and secrets
 * @param {string} idOrName - The id or name
 * @returns {Promise<void>}
 */
const remove = async (deps, idOrName) => {
  const row = await getRow(deps, idOrName);
  const projects = await usedBy(deps, String(row.id));

  if (projects.length > 0) {
    throw conflict(
      `file remote ${row.name} is used by ${projects.join(', ')}; remove those projects first`,
      { reason: 'in_use', usedBy: projects }
    );
  }

  await deps.tx.run(async () => {
    // Another server may have changed the credential since the row was read.
    const removed = await deps.store.get(
      'DELETE FROM file_remotes WHERE id = ? RETURNING secret_ref',
      [row.id]
    );

    if (removed?.secret_ref) {
      await deps.secretsService.release(refToId(String(removed.secret_ref)), {
        table: 'file_remotes',
        id: String(row.id),
      });
    }

    await changed(deps, String(row.id), 'removed');
  });
};

/**
 * SFTP servers, SCP servers and Samba shares file projects come from.
 *
 * @param {FileRemotesDeps} deps - The store, transactor, clock and secrets
 * @returns {BoundOperations<{ list: typeof list, get: typeof get, create:
 * typeof create, update: typeof update, pin: typeof pin, getWithCredentials:
 * typeof getWithCredentials, usedBy: typeof usedBy, remove: typeof remove }>}
 * The remote operations bound to these dependencies.
 */
export const createFileRemotesService = deps =>
  bindOperations(deps, {
    list,
    get,
    create,
    update,
    pin,
    getWithCredentials,
    usedBy,
    remove,
  });
