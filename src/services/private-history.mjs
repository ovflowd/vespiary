import { setImmediate } from 'node:timers/promises';

import { STALE_AFTER_MS } from '#cluster/constants.mjs';

import { CHAT_KEY, SEAL_BATCH, SEALED_MARKER } from './constants.mjs';
import { getValue, getValues, setValue } from './kv.mjs';
import { HISTORY_KINDS } from './private-history-rows.mjs';
import { createPrivateTextService, locked, nodeKey } from './private-text.mjs';

/** @import { ServiceDeps } from './types.d.ts' */
/** @import { PrivateTextDeps } from './private-text.mjs' */
/** @import { HistoryKind } from './private-history-rows.mjs' */

/** The kv key that is true while no plain text is left in freed space. */
const WIPED = 'wiped';

/**
 * Drops sealed values that a clear, a prune or a rename of an older release
 * left beside the plain column it wrote. Needs no key.
 *
 * @param {ServiceDeps} deps - The store
 * @returns {Promise<void>}
 */
const dropLeftovers = async ({ store }) => {
  await store.run(
    `UPDATE web_chat_messages SET text_sealed = NULL
     WHERE text_sealed IS NOT NULL AND text <> ?`,
    [SEALED_MARKER]
  );
  await store.run(
    `UPDATE web_chat_conversations SET title_sealed = NULL
     WHERE title_sealed IS NOT NULL AND title <> ?`,
    [SEALED_MARKER]
  );
};

/**
 * The live nodes that could not read what is sealed now: an older release, or
 * a node with another key, has not said at its current start that it seals
 * with this one.
 *
 * @param {ServiceDeps} deps - The store and clock
 * @param {string} keyId - The key for chats
 * @returns {Promise<string[]>} Their names
 */
const nodesBehind = async (deps, keyId) => {
  const nodes = await deps.store.all(
    `SELECT id, name, started_at FROM nodes
     WHERE role IN ('standalone', 'member') AND last_seen_at >= ?
     ORDER BY name`,
    [deps.clock.now() - STALE_AFTER_MS]
  );
  const said = await getValues(
    deps,
    CHAT_KEY.namespace,
    nodes.map(node => nodeKey(node.id))
  );

  return nodes
    .filter(node => {
      const entry = said.get(nodeKey(node.id));

      return (
        entry?.keyId !== keyId || entry.startedAt !== Number(node.started_at)
      );
    })
    .map(node => String(node.name));
};

/**
 * Whether old chats may be sealed: this node has the key for chats, and every
 * live node that serves them can read what it seals.
 *
 * @param {ServiceDeps} deps - The store, master key, clock and log
 * @param {Set<string>} warned - The warnings given already
 * @returns {Promise<boolean>} Whether to go on
 */
const maySeal = async (deps, warned) => {
  const { secrets, log } = deps;
  const stored = await getValue(deps, CHAT_KEY.namespace, CHAT_KEY.key);
  if (locked(deps) || stored !== secrets.keyId) {
    return false;
  }
  const behind = await nodesBehind(deps, stored);
  const names = behind.join(', ');
  if (names && !warned.has(names)) {
    warned.add(names);
    log.warn(
      { nodes: behind },
      'old private chats stay unencrypted until these nodes run this version with the key for private chats'
    );
  }

  return behind.length === 0;
};

/**
 * Seals the next rows of one kind, in one transaction.
 *
 * @param {ServiceDeps} deps - The store, transactor and master key
 * @param {HistoryKind} kind - What to seal
 * @param {{ after: number | string | undefined, limit: number }} page - Where
 * to go on, and how many rows
 * @returns {Promise<number | string | undefined>} Where the next page starts,
 * undefined after the last one
 */
const sealPage = (deps, kind, { after, limit }) =>
  deps.tx.run(async () => {
    const rows = await kind.rows(deps, after, limit);
    let wrote = false;
    for (const row of rows) {
      const sealed = await kind.seal(deps, row);
      wrote ||= sealed;
    }
    // Saved with the rows: a daemon killed here still wipes at its next start.
    if (wrote && deps.store.driver === 'sqlite') {
      await setValue(deps, {
        namespace: CHAT_KEY.namespace,
        key: WIPED,
        value: false,
      });
    }

    return kind.cursor ? rows.at(-1)?.[kind.cursor] : undefined;
  });

/**
 * @param {ServiceDeps['store']} store - The SQLite store
 * @returns {Promise<boolean>} Once the file is rewritten: whether its log could
 * be emptied, which a page read or a backup that is still running prevents
 */
const rewriteFile = async store => {
  const emptyLog = 'PRAGMA wal_checkpoint(TRUNCATE)';
  try {
    await store.exec('VACUUM');
  } catch (error) {
    // The log of a failed rewrite can be as large as the database, and would
    // keep a full disk full.
    await store.get(emptyLog).catch(() => {});
    throw error;
  }
  const checkpoint = await store.get(emptyLog);

  return checkpoint?.busy === 0;
};

/**
 * SQLite keeps the bytes of rewritten and deleted rows in freed space: rewrites
 * the file once, and again after old text was sealed. The first time does not
 * depend on that, as what was cleared or pruned before left nothing to seal.
 *
 * @param {ServiceDeps} deps - The store and log
 * @returns {Promise<boolean>} False when the file was being read, to try again
 * soon. Any other failure is logged, and the next start tries again.
 */
const wipeFreed = async deps => {
  const { store, log } = deps;
  const wiped = await getValue(deps, CHAT_KEY.namespace, WIPED);
  if (store.driver !== 'sqlite' || wiped === true) {
    return true;
  }

  const left =
    'old private chats are encrypted, but their plain text may still be in the database file';
  try {
    const emptied = await rewriteFile(store);
    if (!emptied) {
      log.warn(`${left}: it is being read, and this is tried again shortly`);

      return false;
    }
    await setValue(deps, {
      namespace: CHAT_KEY.namespace,
      key: WIPED,
      value: true,
    });
  } catch (error) {
    log.warn({ err: error }, `${left}: the next start tries again`);
  }

  return true;
};

/**
 * @param {ServiceDeps} deps - The services' dependencies
 * @param {{ limit: number, warned: Set<string> }} run - The rows of one
 * transaction, and the warnings given already
 * @returns {Promise<boolean>} Whether all of the history was gone through
 */
const sealOnce = async (deps, { limit, warned }) => {
  await dropLeftovers(deps);
  const open = await maySeal(deps, warned);
  if (!open) {
    return false;
  }

  for (const kind of HISTORY_KINDS) {
    let after = kind.start;
    do {
      after = await sealPage(deps, kind, { after, limit });
      // Lets requests and timers run between two transactions.
      await setImmediate();
    } while (after !== undefined);
  }
  const settled = await wipeFreed(deps);

  return settled;
};

/**
 * Everything about the text of private chats: how it is stored, and the pass
 * that seals what was written before. That pass rewrites rows in place, each
 * transaction whole, so it can stop anywhere and run again. After one full run
 * it does nothing.
 *
 * @param {PrivateTextDeps} deps - The store, master key, transactor, clock,
 * log and secrets
 * @returns {ReturnType<typeof createPrivateTextService> & { sealHistory:
 * (options?: { batch?: number }) => Promise<boolean> }} The operations
 */
export const createPrivateChatService = deps => {
  /** @type {Set<string>} */
  const warned = new Set();
  let done = false;

  return {
    ...createPrivateTextService(deps),
    /**
     * @param {{ batch?: number }} [options] - The rows of one transaction
     * @returns {Promise<boolean>} Whether all of the history is sealed
     */
    sealHistory: async ({ batch = SEAL_BATCH } = {}) => {
      if (!done) {
        done = await sealOnce(deps, { limit: batch, warned });
      }

      return done;
    },
  };
};
