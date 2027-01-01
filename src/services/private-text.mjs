import { bindOperations } from '#core/operations.mjs';
import { DM_CONTEXT_NAMESPACE } from '#messaging/constants.mjs';

import { CHAT_KEY, SEALED_MARKER, UNREADABLE } from './constants.mjs';
import { compareAndSet, getValue, openRow, setValue } from './kv.mjs';
import { openText } from './memory-content.mjs';

/** @import { Secrets } from '#core/types.d.ts' */
/** @import { BoundOperations, SecretsService, ServiceDeps } from './types.d.ts' */

/** @typedef {ServiceDeps & { secretsService: SecretsService }} PrivateTextDeps */
/** @typedef {{ at: number, kind: string, text: string }} LastDm */

/**
 * The nodes whose master key is not the one chats are sealed with. They write
 * plain text: what another key sealed, the right one could never read. Keyed by
 * the key object, so two nodes in one process stay apart.
 *
 * @type {WeakSet<Secrets>}
 */
const lockedNodes = new WeakSet();

/**
 * What each sealed value is bound to, so it cannot be moved to another row.
 */
export const aadOf = {
  /**
   * @param {string} id - The request
   * @param {string | null} [personId] - Who posted it
   * @returns {string} The AAD of `requests.text_sealed`
   */
  request: (id, personId) => `request:${id}:${personId ?? ''}`,
  /**
   * @param {string} id - The reply
   * @param {string} requestId - Its request
   * @returns {string} The AAD of `replies.text_sealed`
   */
  reply: (id, requestId) => `reply:${id}:${requestId}`,
  /**
   * @param {string} personId - Whose transcript
   * @returns {string} The AAD of `web_chat_messages.text_sealed`
   */
  chat: personId => `chat:${personId}`,
  /**
   * @param {string} personId - Whose conversation
   * @param {string} id - The conversation
   * @returns {string} The AAD of `web_chat_conversations.title_sealed`
   */
  title: (personId, id) => `chat-title:${personId}:${id}`,
  /**
   * @param {string} id - The upload
   * @returns {string} The AAD of the file's name
   */
  upload: id => `upload:${id}`,
  /**
   * @param {string} key - The channel and person, as `<runtime>:<personId>`
   * @returns {string} The AAD of the last private message sent there
   */
  dmLast: key => `dm-last:${key}`,
};

/**
 * @param {string} nodeId - A node
 * @returns {string} The kv key under which it says which key it seals with
 */
export const nodeKey = nodeId => `node:${nodeId}`;

/**
 * @param {Pick<ServiceDeps, 'secrets' | 'store'>} deps - Master key and store
 * @param {string} value - The text
 * @param {string} aad - What it is bound to
 * @returns {[string, string | null]} The plain column and the sealed one. The
 * text stays plain when empty, or when this node has another key.
 */
export const sealColumn = ({ secrets, store }, value, aad) => {
  if (value === '' || lockedNodes.has(secrets)) {
    return [value, null];
  }
  // A plain parameter loses U+0000 on postgres, which a sealed one would keep.
  const text = store.driver === 'postgres' ? value.replaceAll('\0', '') : value;

  return [SEALED_MARKER, secrets.sealToString(text, aad)];
};

/**
 * @param {Pick<ServiceDeps, 'secrets' | 'store'>} deps - Master key and store
 * @param {boolean} isPrivate - Whether only its person may read it
 * @param {string} value - The text
 * @param {string} aad - What it is bound to
 * @returns {[string, string | null]} The plain column and the sealed one
 */
export const sealWhen = (deps, isPrivate, value, aad) =>
  isPrivate ? sealColumn(deps, value, aad) : [value, null];

/**
 * Only the marker with a sealed value beside it is sealed: a typed marker stays
 * text, and a plain write of an older release wins over what it left behind.
 *
 * @param {Secrets} secrets - The master key
 * @param {string} value - The plain column
 * @param {string | null | undefined} sealed - The sealed column
 * @param {string} aad - What it is bound to
 * @returns {string | null} The text, or null when it cannot be opened. It never
 * throws: one bad row must not break a list or a check of who may see it.
 */
export const openColumn = (secrets, value, sealed, aad) => {
  if (value !== SEALED_MARKER || !sealed) {
    return value;
  }

  try {
    return secrets.openString(sealed, aad).toString('utf8');
  } catch {
    return null;
  }
};

/**
 * @param {Secrets} secrets - The master key
 * @param {string} value - The plain column
 * @param {string | null | undefined} sealed - The sealed column
 * @param {string} aad - What it is bound to
 * @returns {string} The text, or the notice that it cannot be read
 */
export const readColumn = (secrets, value, sealed, aad) =>
  openColumn(secrets, value, sealed, aad) ?? UNREADABLE;

/**
 * As `sealColumn`, for a field of stored JSON: an empty field with `sealed`
 * beside it.
 *
 * @param {Pick<ServiceDeps, 'secrets' | 'store'>} deps - Master key and store
 * @param {string} name - The field
 * @param {string} value - Its text
 * @param {string} aad - What it is bound to
 * @returns {Record<string, string>} The fields to store
 */
export const sealField = (deps, name, value, aad) => {
  const [, sealed] = sealColumn(deps, value, aad);

  return sealed ? { [name]: '', sealed } : { [name]: value };
};

/**
 * @param {Secrets} secrets - The master key
 * @param {string} name - The sealed field
 * @param {Record<string, any>} stored - What `sealField` wrote, among others
 * @param {string} aad - What it is bound to
 * @returns {any} The object with the field opened, empty when it cannot be
 */
export const openField = (secrets, name, stored, aad) => {
  if (!stored.sealed) {
    return stored;
  }
  const { sealed, ...rest } = stored;

  return {
    ...rest,
    [name]: openColumn(secrets, SEALED_MARKER, sealed, aad) ?? '',
  };
};

/**
 * @param {() => unknown} open - Opens something stored
 * @returns {boolean} Whether this key opened it
 */
const opensWith = open => {
  try {
    open();

    return true;
  } catch {
    return false;
  }
};

/**
 * Whether this key was made beside old chats, at this start or an earlier one,
 * as in a container that makes one at each start. Its id is recorded: a later
 * start finds the key file in place and must not take it either.
 *
 * @param {PrivateTextDeps} deps - The store, master key and clock
 * @param {boolean} keyCreated - Whether this start created the master key
 * @returns {Promise<boolean>} Whether it was
 */
const madeBesideChats = async (deps, keyCreated) => {
  const { namespace } = CHAT_KEY;
  const key = `made:${deps.secrets.keyId}`;
  if (!keyCreated) {
    const marked = await getValue(deps, namespace, key);

    return marked !== undefined;
  }
  const chat = await deps.store.get(
    "SELECT 1 FROM requests WHERE chat_kind = 'dm' UNION ALL SELECT 1 FROM web_chat_messages LIMIT 1"
  );
  if (chat) {
    await setValue(deps, { namespace, key, value: true });
  }

  return Boolean(chat);
};

/**
 * Whether what is stored says this key may be the one for chats, where no id
 * was stored yet: a key file that went missing is replaced by a new one.
 *
 * @param {PrivateTextDeps} deps - The store, master key and secrets
 * @param {boolean} keyCreated - Whether this start created the master key
 * @returns {Promise<boolean>} Whether to claim it
 */
const mayClaim = async (deps, keyCreated) => {
  const { store, secrets, secretsService } = deps;
  // First, so that it is recorded even when something else refuses the key too.
  const made = await madeBesideChats(deps, keyCreated);
  if (made) {
    return false;
  }
  const opens = await secretsService.opens();
  if (!opens) {
    return false;
  }
  const memory = await store.get(
    'SELECT * FROM memories ORDER BY updated_at DESC LIMIT 1'
  );
  if (memory && !opensWith(() => openText(deps, memory, memory.id))) {
    return false;
  }
  const entry = await store.get(
    "SELECT namespace, key, value FROM kv WHERE value LIKE 'sealed:%' ORDER BY updated_at DESC LIMIT 1"
  );

  return !entry || opensWith(() => openRow(secrets, entry));
};

/**
 * Tells the other nodes that this start of this node seals with the key for
 * chats. Old chats are sealed only once every live node has said so.
 *
 * @param {PrivateTextDeps} deps - The store, master key, clock and node id
 * @returns {Promise<void>}
 */
const publishKey = async deps => {
  const node = await deps.store.get(
    'SELECT started_at FROM nodes WHERE id = ?',
    [deps.nodeId]
  );
  if (node) {
    await setValue(deps, {
      namespace: CHAT_KEY.namespace,
      key: nodeKey(deps.nodeId),
      value: { keyId: deps.secrets.keyId, startedAt: Number(node.started_at) },
    });
  }
};

/**
 * The check at start: compares this node's key with the one chats are sealed
 * with, or records it as that one. A node with another key never seals.
 *
 * @param {PrivateTextDeps} deps - The store, master key and secrets
 * @param {{ keyCreated: boolean }} start - Whether this start created the key
 * @returns {Promise<{ ok: boolean, stored: string | null, own: string }>}
 * Whether it seals, the stored key id and this node's
 */
const claim = async (deps, { keyCreated }) => {
  const { secrets } = deps;
  const { namespace, key } = CHAT_KEY;
  let stored = await getValue(deps, namespace, key);
  if (stored === undefined) {
    const free = await mayClaim(deps, keyCreated);
    if (free) {
      await compareAndSet(deps, {
        namespace,
        key,
        expected: undefined,
        value: secrets.keyId,
      });
      // Another member may have claimed it first.
      stored = await getValue(deps, namespace, key);
    }
  }
  const ok = stored === secrets.keyId;
  if (ok) {
    lockedNodes.delete(secrets);
    await publishKey(deps);
  } else {
    lockedNodes.add(secrets);
  }

  return { ok, stored: stored ?? null, own: secrets.keyId };
};

/**
 * @param {ServiceDeps} deps - The master key
 * @returns {boolean} Whether this node has another key than the one for chats
 */
export const locked = ({ secrets }) => lockedNodes.has(secrets);

/**
 * Records a master key just made, so no start takes it for chats written before.
 *
 * @param {PrivateTextDeps} deps - The store, master key and clock
 * @returns {Promise<void>}
 */
const recordNewKey = async deps => {
  await madeBesideChats(deps, true);
};

/**
 * Records the last private message sent to a person on a chat channel.
 *
 * @param {ServiceDeps} deps - The store, master key and clock
 * @param {string} key - The channel and person, as `<runtime>:<personId>`
 * @param {LastDm} entry - What was sent, and when
 * @returns {Promise<void>}
 */
const rememberDm = async (deps, key, { at, kind, text }) => {
  const words = sealField(deps, 'text', text, aadOf.dmLast(key));

  await setValue(deps, {
    namespace: DM_CONTEXT_NAMESPACE,
    key,
    value: { at, kind, ...words },
  });
};

/**
 * @param {ServiceDeps} deps - The store and master key
 * @param {string} key - The channel and person, as `<runtime>:<personId>`
 * @returns {Promise<LastDm | undefined>} The last private message sent there,
 * its text empty when it cannot be opened
 */
const lastDm = async (deps, key) => {
  const entry = await getValue(deps, DM_CONTEXT_NAMESPACE, key);

  return entry && openField(deps.secrets, 'text', entry, aadOf.dmLast(key));
};

/**
 * The text of private chats, sealed with the master key in the database: only
 * its person and the orchestrator read it.
 *
 * @param {PrivateTextDeps} deps - The store, master key, clock and secrets
 * @returns {BoundOperations<{ claim: typeof claim,
 * recordNewKey: typeof recordNewKey, locked: typeof locked,
 * rememberDm: typeof rememberDm, lastDm: typeof lastDm }>} The operations
 */
export const createPrivateTextService = deps =>
  bindOperations(deps, { claim, recordNewKey, locked, rememberDm, lastDm });
