import { MINUTE_MS } from '#core/constants.mjs';
import { randomToken } from '#core/ids.mjs';

/** @import { Clock } from '#core/types.d.ts' */
/** @import { KvService } from '#services/types.d.ts' */
/** @import { Ceremony, CeremonyStore } from './types.d.ts' */

const NAMESPACE = 'auth.ceremonies';
const CEREMONY_TTL_MS = 5 * MINUTE_MS;
const CEREMONY_ID = /^\d+\.[\w-]+$/;

/**
 * Pending WebAuthn challenges, kept in the shared `kv` table (sealed with the
 * master key) so the options and verify calls may land on different cluster
 * nodes. Each ceremony is single use. Keys start with the expiry time so stale
 * ones can be pruned without decrypting them.
 *
 * @param {{ kv: KvService, clock: Clock }} deps - The key-value store and the
 * clock
 * @returns {CeremonyStore} The store
 */
export const createCeremonyStore = ({ kv, clock }) => {
  /**
   * Deletes every expired ceremony.
   *
   * @returns {Promise<void>}
   */
  const prune = async () => {
    const now = clock.now();
    const keys = await kv.keys(NAMESPACE);

    for (const key of keys) {
      if (Number(key.split('.')[0]) <= now) {
        await kv.delete(NAMESPACE, key);
      }
    }
  };

  return {
    /**
     * Stores a new ceremony.
     *
     * @param {Omit<Ceremony, 'expiresAt'>} ceremony - The challenge and what
     * it is for
     * @returns {Promise<string>} The ceremony id handed to the browser
     */
    async begin(ceremony) {
      await prune();

      const expiresAt = clock.now() + CEREMONY_TTL_MS;
      const id = `${expiresAt}.${randomToken(18)}`;

      await kv.set(
        NAMESPACE,
        id,
        { ...ceremony, expiresAt },
        { encrypt: true }
      );

      return id;
    },

    /**
     * Takes the ceremony out of the store: a second call with the same id
     * returns null, so a challenge can never be answered twice, even by two
     * nodes racing.
     *
     * @param {string} id - The ceremony id from the browser
     * @param {Ceremony['kind']} kind - The kind of ceremony expected
     * @returns {Promise<Ceremony | null>} The ceremony, or null when unknown,
     * expired, of another kind or already taken
     */
    async take(id, kind) {
      if (!CEREMONY_ID.test(id)) {
        return null;
      }

      const stored = await kv.get(NAMESPACE, id);
      const ceremony = /** @type {Ceremony | undefined} */ (stored);

      if (!ceremony) {
        return null;
      }

      const removed = await kv.delete(NAMESPACE, id);
      const usable =
        removed && ceremony.kind === kind && ceremony.expiresAt > clock.now();

      return usable ? ceremony : null;
    },
  };
};
