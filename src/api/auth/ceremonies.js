import { randomToken } from "../../core/ids.js";

/** @import { KvService } from '../../services/kv.js' */

const NAMESPACE = "auth.ceremonies";
const CEREMONY_TTL_MS = 5 * 60_000;

/**
 * @typedef {object} Ceremony
 * @property {'register' | 'login'} kind
 * @property {string} challenge
 * @property {string} rpId
 * @property {string[]} origins
 * @property {'setup' | 'invite' | 'session' | null} purpose
 * @property {string | null} secret     setup code or invite code, re-checked when the ceremony completes
 * @property {string | null} label
 * @property {number} expiresAt
 */

/**
 * Pending WebAuthn challenges, kept in the shared `kv` table (sealed with the master key) so the options and verify
 * calls may land on different cluster nodes. Each ceremony is single use. Keys start with the expiry time so stale
 * ones can be pruned without decrypting them.
 * @param {{ kv: KvService, clock: { now: () => number } }} deps
 */
export function createCeremonyStore({ kv, clock }) {
  const prune = async () => {
    const now = clock.now();
    const keys = await kv.keys(NAMESPACE);
    for (const key of keys) {
      if (Number(key.split(".")[0]) <= now) await kv.delete(NAMESPACE, key);
    }
  };

  return {
    /**
     * @param {Omit<Ceremony, 'expiresAt'>} ceremony
     * @returns {Promise<string>} the ceremony id handed to the browser
     */
    async begin(ceremony) {
      await prune();
      const expiresAt = clock.now() + CEREMONY_TTL_MS;
      const id = `${expiresAt}.${randomToken(18)}`;
      await kv.set(NAMESPACE, id, { ...ceremony, expiresAt }, { encrypt: true });
      return id;
    },

    /**
     * Takes the ceremony out of the store: a second call with the same id returns null, so a challenge can never be
     * answered twice, even by two nodes racing.
     * @param {string} id
     * @param {Ceremony['kind']} kind
     * @returns {Promise<Ceremony | null>}
     */
    async take(id, kind) {
      if (!/^\d+\.[\w-]+$/.test(id)) return null;
      const stored = await kv.get(NAMESPACE, id);
      const ceremony = /** @type {Ceremony | undefined} */ (stored);
      if (!ceremony) return null;
      const removed = await kv.delete(NAMESPACE, id);
      if (!removed || ceremony.kind !== kind || ceremony.expiresAt <= clock.now()) return null;
      return ceremony;
    },
  };
}

/** @typedef {ReturnType<typeof createCeremonyStore>} CeremonyStore */
