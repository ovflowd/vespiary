/** @import { ScopedKv } from '../model.js' */

const CREDS = "wa:creds";
const LINKED = "wa:linked";
const KEY_PREFIX = "wa:key:";

/**
 * @param {string} type
 * @param {string} id
 */
const keyName = (type, id) => `${KEY_PREFIX}${type}:${id}`;

/**
 * @typedef {object} BaileysAuthLib
 * @property {{ replacer: (key: string, value: any) => any, reviver: (key: string, value: any) => any }} BufferJSON
 * @property {() => any} initAuthCreds
 * @property {any} proto
 */

/**
 * Baileys auth state kept in the shared, encrypted kv store instead of a folder, so the linked WhatsApp session moves
 * with the leader on failover and is sealed with the master key at rest.
 * @param {ScopedKv} kv
 * @param {BaileysAuthLib} lib
 */
export async function useKvAuthState(kv, lib) {
  /** @param {string} key */
  const read = async (key) => {
    const raw = await kv.get(key);
    if (typeof raw !== "string") return null;
    return JSON.parse(raw, lib.BufferJSON.reviver);
  };
  /**
   * @param {string} key
   * @param {unknown} value
   */
  const write = (key, value) => kv.set(key, JSON.stringify(value, lib.BufferJSON.replacer));
  const stored = await read(CREDS);
  const creds = stored ?? lib.initAuthCreds();
  const storedLinked = await kv.get(LINKED);
  let linked = storedLinked === true;

  return {
    state: {
      creds,
      keys: {
        /**
         * @param {string} type
         * @param {string[]} ids
         */
        async get(type, ids) {
          /** @type {Record<string, any>} */
          const out = {};
          for (const id of ids) {
            let value = await read(keyName(type, id));
            if (value && type === "app-state-sync-key") value = lib.proto.Message.AppStateSyncKeyData.fromObject(value);
            if (value !== null && value !== undefined) out[id] = value;
          }
          return out;
        },
        /** @param {Record<string, Record<string, unknown>>} data */
        async set(data) {
          for (const [type, entries] of Object.entries(data)) {
            for (const [id, value] of Object.entries(entries ?? {})) {
              if (value) await write(keyName(type, id), value);
              else await kv.delete(keyName(type, id));
            }
          }
        },
        async clear() {
          const keys = await kv.keys();
          for (const key of keys) {
            if (key.startsWith(KEY_PREFIX)) await kv.delete(key);
          }
        },
      },
    },

    saveCreds: () => write(CREDS, creds),

    /**
     * Whether WhatsApp knows this device. QR-linked sessions set `me` but may keep `registered` false; requesting a
     * phone-number code sets `me` and `pairingCode` before anything is linked, so `me` alone does not count then.
     */
    isLinked: () => Boolean(creds.registered || linked || (creds.me && !creds.pairingCode)),

    /** Records that a connection opened with these credentials: from then on they are a linked session. */
    async markLinked() {
      if (linked) return;
      linked = true;
      await kv.set(LINKED, true);
    },

    /** Forgets the session entirely (logged out, or a half-finished pairing). */
    async wipe() {
      const keys = await kv.keys();
      for (const key of keys) {
        if (key === CREDS || key === LINKED || key.startsWith(KEY_PREFIX)) await kv.delete(key);
      }
    },
  };
}

/** @typedef {Awaited<ReturnType<typeof useKvAuthState>>} KvAuthState */
