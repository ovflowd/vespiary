/** @import { ScopedKv } from '../types.d.ts' */

const CREDS = 'wa:creds';
const LINKED = 'wa:linked';
const KEY_PREFIX = 'wa:key:';
const LID_PAIRS_PREFIX = `${KEY_PREFIX}lid-mapping:`;
const LID_PAIRS_CLEARED = 'wa:lid-pairs-cleared';

/**
 * @typedef {object} BaileysAuthLib
 * @property
 * {{ replacer: (key: string, value: any) => any, reviver: (key: string, value: any) => any }}
 * BufferJSON - Buffer-aware JSON
 * @property {() => any} initAuthCreds - Fresh credentials
 * @property {any} proto - Baileys protobufs
 */

/**
 * The kv key of a signal key.
 *
 * @param {string} type - Key type
 * @param {string} id - Key id
 * @returns {string} The kv key
 */
const keyName = (type, id) => `${KEY_PREFIX}${type}:${id}`;

/**
 * Baileys' signal key store over the kv store.
 */
class KvKeyStore {
  #kv;
  #lib;

  /**
   * Wraps a kv store.
   *
   * @param {ScopedKv} kv - The channel's kv store
   * @param {BaileysAuthLib} lib - Baileys, for its JSON and protobufs
   */
  constructor(kv, lib) {
    this.#kv = kv;
    this.#lib = lib;
  }

  /**
   * Reads a JSON value with Buffers revived.
   *
   * @param {string} key - The kv key
   * @returns {Promise<any>} The value, or null
   */
  async read(key) {
    const raw = await this.#kv.get(key);

    if (typeof raw !== 'string') {
      return null;
    }

    return JSON.parse(raw, this.#lib.BufferJSON.reviver);
  }

  /**
   * Writes a value as Buffer-aware JSON.
   *
   * @param {string} key - The kv key
   * @param {unknown} value - The value
   * @returns {Promise<void>}
   */
  async write(key, value) {
    await this.#kv.set(
      key,
      JSON.stringify(value, this.#lib.BufferJSON.replacer)
    );
  }

  /**
   * Reads signal keys.
   *
   * @param {string} type - Key type
   * @param {string[]} ids - Key ids
   * @returns {Promise<Record<string, any>>} The keys found, by id
   */
  async get(type, ids) {
    /** @type {Record<string, any>} */
    const out = {};

    for (const id of ids) {
      let value = await this.read(keyName(type, id));

      if (value && type === 'app-state-sync-key') {
        value = this.#lib.proto.Message.AppStateSyncKeyData.fromObject(value);
      }

      if (value !== null && value !== undefined) {
        out[id] = value;
      }
    }

    return out;
  }

  /**
   * Writes signal keys; an empty value deletes its key.
   *
   * @param {Record<string, Record<string, unknown>>} data - Keys by type and id
   * @returns {Promise<void>}
   */
  async set(data) {
    for (const [type, entries] of Object.entries(data)) {
      for (const [id, value] of Object.entries(entries ?? {})) {
        if (value) {
          await this.write(keyName(type, id), value);
        } else {
          await this.#kv.delete(keyName(type, id));
        }
      }
    }
  }

  /**
   * Deletes every signal key.
   *
   * @returns {Promise<void>}
   */
  async clear() {
    const keys = await this.#kv.keys();

    for (const key of keys) {
      if (key.startsWith(KEY_PREFIX)) {
        await this.#kv.delete(key);
      }
    }
  }
}

/**
 * Baileys auth state kept in the shared, encrypted kv store instead of a
 * folder, so the linked WhatsApp session moves with the leader on failover and
 * is sealed with the master key at rest.
 */
export class KvAuthState {
  #kv;
  #linked;
  state;

  /**
   * Wraps loaded credentials; use `useKvAuthState` to load them.
   *
   * @param {ScopedKv} kv - The channel's kv store
   * @param {KvKeyStore} keys - The signal key store
   * @param {{ creds: any, linked: boolean }} loaded - Credentials and the
   * linked flag
   */
  constructor(kv, keys, { creds, linked }) {
    this.#kv = kv;
    this.#linked = linked;
    this.state = { creds, keys };
  }

  /**
   * Writes the credentials Baileys changed, so the pairing survives a restart.
   *
   * @returns {Promise<void>}
   */
  saveCreds() {
    return this.state.keys.write(CREDS, this.state.creds);
  }

  /**
   * Whether WhatsApp knows this device. With a phone-number code, `me`,
   * `pairingCode` and `registered` are all set before anything is linked. Only
   * the finished link sets `account`; without it Baileys registers a new device
   * on the next connection.
   *
   * @returns {boolean} True for a linked session
   */
  isLinked() {
    const { creds } = this.state;

    return Boolean(
      this.#linked || (creds.me && (creds.account || !creds.pairingCode))
    );
  }

  /**
   * Records that a connection opened with these credentials: from then on they
   * are a linked session.
   *
   * @returns {Promise<void>}
   */
  async markLinked() {
    if (this.#linked) {
      return;
    }

    this.#linked = true;
    await this.#kv.set(LINKED, true);
  }

  /**
   * Forgets the session entirely (logged out, or a half-finished pairing).
   *
   * @returns {Promise<void>}
   */
  async wipe() {
    const keys = await this.#kv.keys();

    for (const key of keys) {
      if (
        [CREDS, LINKED, LID_PAIRS_CLEARED].includes(key) ||
        key.startsWith(KEY_PREFIX)
      ) {
        await this.#kv.delete(key);
      }
    }
  }
}

/**
 * Deletes, once, the pairs of LID and phone number that earlier versions kept.
 * Baileys only needs them to find the encryption session of a number: it asks
 * WhatsApp again for a pair it lacks, and the sessions stay.
 *
 * @param {ScopedKv} kv - The channel's kv store
 * @returns {Promise<void>}
 */
const clearLidPairs = async kv => {
  const cleared = await kv.get(LID_PAIRS_CLEARED);

  if (cleared) {
    return;
  }

  const keys = await kv.keys();

  for (const key of keys) {
    if (key.startsWith(LID_PAIRS_PREFIX)) {
      await kv.delete(key);
    }
  }

  await kv.set(LID_PAIRS_CLEARED, 'yes');
};

/**
 * Loads the WhatsApp session of a channel, or fresh credentials.
 *
 * @param {ScopedKv} kv - The channel's kv store
 * @param {BaileysAuthLib} lib - Baileys, for its JSON, credentials and
 * protobufs
 * @returns {Promise<KvAuthState>} The auth state
 */
export const useKvAuthState = async (kv, lib) => {
  await clearLidPairs(kv);

  const keys = new KvKeyStore(kv, lib);
  const stored = await keys.read(CREDS);
  const linked = await kv.get(LINKED);

  return new KvAuthState(kv, keys, {
    creds: stored ?? lib.initAuthCreds(),
    linked: linked === true,
  });
};
