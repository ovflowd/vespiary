import { conflict, TOKEN_REFUSED, unauthenticated } from '#core/errors.mjs';
import { bindOperations } from '#core/operations.mjs';
import { fromJson } from '#store/columns.mjs';

import { JOIN_CODE_TTL_MS, JOIN_CODES, TOKEN_BINDINGS } from './constants.mjs';
import { moveForward, storeForward } from './forwards.mjs';
import { getValue, setValue } from './kv.mjs';
import { lockPeople } from './people-checks.mjs';
import { create as createToken, revokeAudited } from './tokens.mjs';

/** @import { Row } from '#store/types.d.ts' */
/** @import { NewForward, ServiceDeps } from './types.d.ts' */
/** @import { BoundOperations } from './types.d.ts' */

/**
 * Creates a node token that ends at a time. A token is made with how long it
 * lives, so both are worked out from one look at the clock: with two, it would
 * end a little late.
 *
 * @param {ServiceDeps} deps - The store, transactor and clock
 * @param {{ label: string, ownerId?: string }} input - Its label and owner
 * @param {number} end - When it ends; one that is over ends in a second, the
 * shortest a token lives
 * @returns {ReturnType<typeof createToken>} The token and its metadata
 */
const createUntil = (deps, input, end) => {
  const now = deps.clock.now();
  /** @returns {number} The time of that one look */
  const still = () => now;

  return createToken(
    { ...deps, clock: { now: still } },
    { ...input, role: 'node', ttl: Math.max(1000, end - now) }
  );
};

/**
 * Creates the code that lets one machine join: a `node` token that ends
 * after a day unless a machine joins with it.
 *
 * @param {ServiceDeps} deps - The store, transactor and clock
 * @param
 * {{ label: string, ownerId?: string, ttl: number | null, until?: number | null, madeWith?: string, forward?: NewForward }}
 * input - The code's label, who makes it, how long the node may work once it
 * joined, in ms (null: for good), when code and node end at the latest, the API
 * token it is made with, without which it lets nobody in, and the SSH
 * connection to a machine that cannot open this primary
 * @returns {ReturnType<typeof createToken>} The code and its metadata
 */
const create = (deps, { ttl, until = null, madeWith, forward, ...input }) =>
  deps.tx.run(async () => {
    const day = deps.clock.now() + JOIN_CODE_TTL_MS;
    const code = await createUntil(
      deps,
      input,
      Math.min(day, until ?? Infinity)
    );

    await setValue(deps, {
      namespace: JOIN_CODES,
      key: code.id,
      value: { code: code.id, ttl, until, madeWith },
    });

    if (forward) {
      await storeForward(deps, code.id, forward);
    }

    return code;
  });

/**
 * Refuses a join code whose API token was revoked or no longer works: whoever
 * took that token must not keep a way in.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string | undefined} id - The API token the code was made with
 * @returns {Promise<void>}
 */
const assertMakerLives = async ({ store }, id) => {
  if (!id) {
    return;
  }

  const maker = await store.get(
    'SELECT id FROM api_tokens WHERE id = ? AND revoked = 0 AND retired = 0',
    [id]
  );

  if (!maker) {
    throw unauthenticated(
      'the API token this join code was made with was revoked or no longer works'
    );
  }
};

/**
 * Reads a live token in the transaction that swaps or binds it: the request
 * was let in before the transaction, and the token may have ended since. The
 * lock is the one that ending a person's tokens takes, so neither misses
 * tokens the other is about to store.
 *
 * @param {ServiceDeps} deps - The store and clock
 * @param {string} id - The token
 * @returns {Promise<Row>} Its row, with `join_code` when it is a join code or
 * came from one and no machine has joined yet
 */
const lockLive = async (deps, id) => {
  await lockPeople(deps);

  const row = await deps.store.get(
    `SELECT t.id, t.label, t.owner_id, t.expires_at, k.value AS join_code
       FROM api_tokens t
       LEFT JOIN kv k ON k.namespace = ? AND k.key = t.id
      WHERE t.id = ? AND t.revoked = 0
        AND (t.expires_at IS NULL OR t.expires_at > ?)`,
    [JOIN_CODES, id, deps.clock.now()]
  );

  if (!row) {
    throw unauthenticated(TOKEN_REFUSED);
  }

  await assertMakerLives(deps, fromJson(row.join_code, null)?.madeWith);

  return row;
};

/**
 * The live tokens of a code: itself, and the one it was last swapped for.
 *
 * @param {ServiceDeps} deps - The store and clock
 * @param {string} joinCode - What the store holds for each of them
 * @returns {Promise<Row[]>} Their ids, labels and roles
 */
const liveTokens = ({ store, clock }, joinCode) =>
  store.all(
    `SELECT t.id, t.label, t.role FROM api_tokens t
       JOIN kv k ON k.namespace = ? AND k.key = t.id
      WHERE k.value = ? AND t.revoked = 0 AND t.expires_at > ?`,
    [JOIN_CODES, joinCode, clock.now()]
  );

/**
 * Swaps an unused code for the token its machine keeps. The code still works
 * after that, so a machine that never got the answer asks again; the first
 * join ends it. Each swap ends the token of the one before: were a daemon that
 * still has that one let in, the token now in the machine's config would end.
 * Until the join, the new token ends with the code.
 *
 * @param {ServiceDeps} deps - The store, transactor and clock
 * @param {string} id - The code
 * @returns {Promise<Awaited<ReturnType<typeof createToken>> | null>} The new
 * token, or null for a token that is no unused code: its machine keeps it
 */
const swap = (deps, id) =>
  deps.tx.run(async () => {
    const row = await lockLive(deps, id);
    const joinCode = fromJson(row.join_code, null);

    if (joinCode?.code !== id) {
      return null;
    }

    const live = await liveTokens(deps, row.join_code);
    // In the code's last second this one lives too long, but nothing joins
    // with it once the code is over.
    const token = await createUntil(
      deps,
      { ownerId: row.owner_id ?? undefined, label: row.label },
      Number(row.expires_at)
    );

    await setValue(deps, {
      namespace: JOIN_CODES,
      key: token.id,
      value: joinCode,
    });
    await revokeAudited(
      deps,
      live.filter(previous => previous.id !== id),
      () => ({ reason: 'its join code was swapped again' })
    );

    return token;
  });

/**
 * Ends a code at the first join and lifts the day the joining token had left.
 * When the code itself joins, from a CLI that does not swap it, the token it
 * was swapped for ends instead.
 *
 * @param {ServiceDeps} deps - The store, transactor, clock and event bus
 * @param {Row} row - The joining token
 * @returns {Promise<void>}
 */
const endCode = async (deps, { id, join_code: joinCode }) => {
  const { store, clock } = deps;
  const { code, ttl, until } = JSON.parse(joinCode);
  const live = await liveTokens(deps, joinCode);

  if (!live.some(token => token.id === code)) {
    throw unauthenticated('the join code of this token was revoked');
  }

  await moveForward(deps, code, id);

  const end = Math.min(
    ttl === null ? Infinity : clock.now() + ttl,
    until ?? Infinity
  );

  await store.run('UPDATE api_tokens SET expires_at = ? WHERE id = ?', [
    end === Infinity ? null : end,
    id,
  ]);
  await store.run('DELETE FROM kv WHERE namespace = ? AND value = ?', [
    JOIN_CODES,
    joinCode,
  ]);
  await revokeAudited(
    deps,
    live.filter(token => token.id !== id),
    () => ({ reason: 'its join code was used' })
  );
};

/**
 * Binds a `node` token to the node that joins with it, and ends the join code
 * it is or came from. Both or neither: a token between the two would count as
 * unused, and end with the person who made it.
 *
 * @param {ServiceDeps} deps - The store, transactor, clock and event bus
 * @param {string} id - The token
 * @param {string} nodeId - The node
 * @param {() => Promise<void>} [check] - What must still hold of the join when
 * it is stored
 * @returns {Promise<void>}
 */
const bind = (deps, id, nodeId, check) =>
  deps.tx.run(async () => {
    const row = await lockLive(deps, id);
    const bound = await getValue(deps, TOKEN_BINDINGS, id);

    if (bound && bound !== nodeId) {
      throw conflict(`this node token is bound to node ${bound}`);
    }

    // lockLive took the people lock: joins take turns from here to the commit,
    // so this sees every binding stored before.
    await check?.();

    await setValue(deps, {
      namespace: TOKEN_BINDINGS,
      key: id,
      value: nodeId,
    });

    if (row.join_code) {
      await endCode(deps, row);
    }
  });

/**
 * What `vespiary nodes add` gives out: a code for one machine. `init --join`
 * swaps it for the token the machine keeps, so what was pasted, and what
 * shells and templates kept of it, opens nothing once the machine joined.
 *
 * @param {ServiceDeps} deps - The store, transactor, clock and event bus
 * @returns {BoundOperations<{ create: typeof create, swap: typeof swap, bind: typeof bind }>} The join code operations bound to these dependencies.
 */
export const createJoinCodesService = deps =>
  bindOperations(deps, { create, swap, bind });
