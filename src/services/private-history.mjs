import { setImmediate } from 'node:timers/promises';

import { STALE_AFTER_MS } from '#cluster/constants.mjs';
import { MIGRATIONS } from '#store/migrations/index.mjs';
import { sqlList } from '#store/sql.mjs';

import {
  ACTIVE_STATES,
  CHAT_KEY,
  SEAL_BATCH,
  SEALED_MARKER,
  WIPE_WAIT_MS,
} from './constants.mjs';
import { getValue, getValues, setValue } from './kv.mjs';
import { HISTORY_KINDS } from './private-history-rows.mjs';
import { createPrivateTextService, locked, nodeKey } from './private-text.mjs';

/** @import { ServiceDeps } from './types.d.ts' */
/** @import { PrivateTextDeps } from './private-text.mjs' */
/** @import { HistoryKind } from './private-history-rows.mjs' */

/** The kv key that is true while no plain text is left in freed space. */
const WIPED = 'wiped';
/** The kv key that says since when the rewrite waits for running jobs. */
const WAITING = 'wipe-waiting-since';

/**
 * A database that this start or `init` created never held text that a later
 * rewrite of the file would have to erase: it frees nothing without blanking it.
 *
 * @param {ServiceDeps['store']} store - The migrated store
 * @param {string[]} applied - The migrations just applied
 * @returns {Promise<void>}
 */
export const markNewStore = async (store, applied) => {
  if (store.driver === 'sqlite' && applied[0] === MIGRATIONS[0]?.id) {
    await store.run(
      `INSERT INTO kv (namespace, key, value, updated_at) VALUES (?, ?, 'true', ?)
       ON CONFLICT (namespace, key) DO NOTHING`,
      [CHAT_KEY.namespace, WIPED, Date.now()]
    );
  }
};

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
 * The rewrite holds up every write and most reads until it is done, so it waits
 * for a moment without a running job, but not for ever.
 *
 * @param {ServiceDeps} deps - The store, clock and log
 * @returns {Promise<boolean>} Whether to rewrite now
 */
const mayRewrite = async deps => {
  const { store, clock, log } = deps;
  const busy = await store.get(
    `SELECT 1 FROM jobs WHERE state IN ${sqlList(ACTIVE_STATES)} LIMIT 1`,
    [...ACTIVE_STATES]
  );
  if (!busy) {
    return true;
  }

  const since = await getValue(deps, CHAT_KEY.namespace, WAITING);
  if (typeof since === 'number') {
    return clock.now() - since >= WIPE_WAIT_MS;
  }

  await setValue(deps, {
    namespace: CHAT_KEY.namespace,
    key: WAITING,
    value: clock.now(),
  });
  log.info(
    'the database file is rewritten once no job runs, to erase old plain text, and after a day in any case'
  );

  return false;
};

/**
 * SQLite keeps the bytes of rewritten and deleted rows in freed space: rewrites
 * the file once, and again after old text was sealed. The first time does not
 * depend on that, as what was cleared or pruned before left nothing to seal.
 *
 * @param {ServiceDeps} deps - The store, clock and log
 * @returns {Promise<boolean>} False when jobs run or the file was being read,
 * to try again soon. Any other failure is logged, and the next start tries again.
 */
const wipeFreed = async deps => {
  const { store, log } = deps;
  const wiped = await getValue(deps, CHAT_KEY.namespace, WIPED);
  if (store.driver !== 'sqlite' || wiped === true) {
    return true;
  }

  const now = await mayRewrite(deps);
  if (!now) {
    return false;
  }

  const left =
    'old private chats are encrypted, but their plain text may still be in the database file';
  try {
    log.info(
      'rewriting the database file to erase old plain text: nothing is written and most requests wait until it is done'
    );
    const started = performance.now();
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
    // The next rewrite waits anew.
    await setValue(deps, {
      namespace: CHAT_KEY.namespace,
      key: WAITING,
      value: null,
    });
    log.info(
      { ms: Math.round(performance.now() - started) },
      'rewrote the database file'
    );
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
const sweepHistory = async (deps, { limit, warned }) => {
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

  return true;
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
  // Gone through once: a rewrite that still waits does not read it all again.
  let swept = false;
  let done = false;

  return {
    ...createPrivateTextService(deps),
    /**
     * @param {{ batch?: number }} [options] - The rows of one transaction
     * @returns {Promise<boolean>} Whether all of the history is sealed and no
     * rewrite of the file is left to try again
     */
    sealHistory: async ({ batch = SEAL_BATCH } = {}) => {
      if (!done) {
        if (!swept) {
          swept = await sweepHistory(deps, { limit: batch, warned });
        }
        if (swept) {
          done = await wipeFreed(deps);
        }
      }

      return done;
    },
  };
};
