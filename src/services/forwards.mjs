import { z } from 'zod';

import { notFound } from '#core/errors.mjs';
import { bindOperations } from '#core/operations.mjs';
import { fromFlag, fromJson } from '#store/columns.mjs';

import { FORWARDS, TOKEN_BINDINGS } from './constants.mjs';
import { host, user } from './file-remotes.mjs';
import { getValue, setValue } from './kv.mjs';

/** @import { Row } from '#store/types.d.ts' */
/** @import { Forward, NewForward, ServiceDeps, StoredForward } from './types.d.ts' */
/** @import { BoundOperations } from './types.d.ts' */

/** Where a machine is, and the one host key that proves it. */
export const forwardTarget = z.strictObject({
  host,
  port: z.number().int().min(1).max(65_535),
  user,
  hostKey: z
    .string()
    .max(500)
    .regex(/^ssh-ed25519 [A-Za-z0-9+/]+={0,2}$/, 'not an ed25519 host key'),
});

/**
 * What the sealed key of a connection is bound to.
 *
 * @param {string} id - The connection, which stays the same with every token
 * @returns {string} The AAD
 */
export const forwardAad = id => `${FORWARDS}:${id}`;

/**
 * Writes the SSH connection that belongs to a token.
 *
 * @param {ServiceDeps} deps - The store and the clock
 * @param {string} tokenId - The token
 * @param {StoredForward} forward - The connection, its key sealed
 * @returns {Promise<void>}
 */
const write = (deps, tokenId, forward) =>
  setValue(deps, { namespace: FORWARDS, key: tokenId, value: forward });

/**
 * Keeps the SSH connection of a new join code. Only its private key is sealed:
 * without the master key everything else can still be shown.
 *
 * @param {ServiceDeps} deps - The store, the master key and the clock
 * @param {string} code - The code, which also becomes the connection's id
 * @param {NewForward} forward - The connection
 * @returns {Promise<void>}
 */
export const storeForward = (deps, code, forward) =>
  write(deps, code, {
    ...forward,
    id: code,
    privateKey: deps.secrets.sealToString(forward.privateKey, forwardAad(code)),
  });

/**
 * Deletes a connection and its key.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string} tokenId - The token it belongs to
 * @returns {Promise<void>}
 */
const drop = async ({ store }, tokenId) => {
  await store.run('DELETE FROM kv WHERE namespace = ? AND key = ?', [
    FORWARDS,
    tokenId,
  ]);
};

/**
 * Gives the connection of a join code to the token its machine joined with,
 * inside the transaction that ends the code. It keeps its id, and stays open.
 *
 * @param {ServiceDeps} deps - The store and the clock
 * @param {string} code - The join code
 * @param {string} tokenId - The joining token, which can be the code itself
 * @returns {Promise<void>}
 */
export const moveForward = async (deps, code, tokenId) => {
  const forward = await getValue(deps, FORWARDS, code);

  if (forward && code !== tokenId) {
    await write(deps, tokenId, forward);
    await drop(deps, code);
  }
};

/**
 * The stored connections with the state of their tokens.
 *
 * @param {ServiceDeps} deps - The store
 * @returns {Promise<Row[]>} The rows
 */
const readRows = ({ store }) =>
  store.all(
    `SELECT k.key, k.value, t.label, t.revoked, t.expires_at, b.value AS node
       FROM kv k
       LEFT JOIN api_tokens t ON t.id = k.key
       LEFT JOIN kv b ON b.namespace = ? AND b.key = k.key
      WHERE k.namespace = ? ORDER BY k.key`,
    [TOKEN_BINDINGS, FORWARDS]
  );

/**
 * Whether the token of a connection still works.
 *
 * @param {Row} row - The connection's row
 * @param {number} now - The current time
 * @returns {boolean} False also when the token was pruned
 */
const isLive = ({ label, revoked, expires_at: expiresAt }, now) =>
  label !== null &&
  !fromFlag(revoked) &&
  (expiresAt === null || Number(expiresAt) > now);

/**
 * The connections of rows whose token still works.
 *
 * @param {Row[]} rows - Every connection's row
 * @param {number} now - The current time
 * @returns {Forward[]} The connections, without their private keys
 */
const liveForwards = (rows, now) =>
  rows
    .filter(row => isLive(row, now))
    .map(row => {
      const { privateKey: _sealed, ...forward } = fromJson(row.value, null);

      return {
        ...forward,
        tokenId: row.key,
        name: row.label,
        nodeId: fromJson(row.node, null),
      };
    });

/**
 * Every connection whose token still works.
 *
 * @param {ServiceDeps} deps - The store and the clock
 * @returns {Promise<Forward[]>} The connections, without their private keys
 */
const list = async deps => {
  const rows = await readRows(deps);

  return liveForwards(rows, deps.clock.now());
};

/**
 * Deletes the connections of tokens that ended, and with them their keys.
 *
 * @param {ServiceDeps} deps - The store and the clock
 * @returns {Promise<Forward[]>} The connections left
 */
const dropEnded = async deps => {
  const rows = await readRows(deps);
  const now = deps.clock.now();

  for (const row of rows.filter(item => !isLive(item, now))) {
    await drop(deps, row.key);
  }

  return liveForwards(rows, now);
};

/**
 * The private key of a connection, for the moment it is opened.
 *
 * @param {ServiceDeps} deps - The store and the master key
 * @param {string} tokenId - The token it belongs to
 * @returns {Promise<string>} The key
 */
const privateKey = async (deps, tokenId) => {
  /** @type {StoredForward | undefined} */
  const forward = await getValue(deps, FORWARDS, tokenId);

  if (!forward) {
    throw notFound('this SSH connection has ended');
  }

  return deps.secrets
    .openString(forward.privateKey, forwardAad(forward.id))
    .toString('utf8');
};

/**
 * Moves a node's connection to where its machine is now, or ends it. Also when
 * nothing changed: whoever asks wants it to be tried again now.
 *
 * @param {ServiceDeps} deps - The store, transactor and clock
 * @param {string} nodeId - The node
 * @param {z.output<typeof forwardTarget> | null} target - The machine, or null
 * when the node reaches this primary itself
 * @returns {Promise<Forward>} The connection
 */
const update = (deps, nodeId, target) =>
  deps.tx.run(async () => {
    const forwards = await list(deps);
    const forward = forwards.find(item => item.nodeId === nodeId);
    const tokenId = forward?.tokenId ?? '';
    // Somebody else may be ending it at this moment.
    const stored = await getValue(deps, FORWARDS, tokenId, { lock: true });

    if (!forward || !stored) {
      throw notFound(`this primary holds no SSH connection to node ${nodeId}`);
    }

    if (target) {
      const changedAt = deps.clock.now();

      await write(deps, tokenId, { ...stored, target, changedAt });
    } else {
      await drop(deps, tokenId);
    }

    return forward;
  });

/**
 * The SSH connections this primary holds to nodes that cannot open it. Each
 * belongs to a token, the join code first and then the node's own, and ends
 * with it.
 *
 * @param {ServiceDeps} deps - The store, transactor, master key and clock
 * @returns {BoundOperations<{ list: typeof list, dropEnded: typeof dropEnded, privateKey: typeof privateKey, update: typeof update }>} The forward operations bound to these dependencies.
 */
export const createForwardsService = deps =>
  bindOperations(deps, { list, dropEnded, privateKey, update });
