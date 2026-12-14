/** @import { ServiceDeps } from './shared.js' */

/**
 * @typedef {object} Lease
 * @property {string} name
 * @property {string} holder
 * @property {number} epoch
 * @property {number} expiresAt
 */

/**
 * @param {any} row
 * @returns {Lease}
 */
const toLease = (row) => ({
  name: row.name,
  holder: row.holder,
  epoch: Number(row.epoch),
  expiresAt: Number(row.expires_at),
});

/**
 * Named TTL leases with a monotonically increasing epoch (fencing token): leader election and other singletons.
 * Every write is a compare-and-set, run SERIALIZABLE on postgres with retries.
 * @param {ServiceDeps} deps
 */
export function createLeasesService({ store, tx, clock }) {
  return {
    /**
     * @param {string} name
     * @returns {Promise<Lease | null>}
     */
    async get(name) {
      const row = await store.get("SELECT * FROM leases WHERE name = ?", [name]);
      return row ? toLease(row) : null;
    },

    /**
     * Takes the lease when it is free, expired, or already ours (then it is renewed and keeps its epoch).
     * A takeover bumps the epoch.
     * @param {string} name
     * @param {string} holder
     * @param {number} ttlMs
     * @returns {Promise<{ acquired: boolean, lease: Lease | null }>}
     */
    async acquire(name, holder, ttlMs) {
      return tx.run(
        async () => {
          const now = clock.now();
          const row = await store.get("SELECT * FROM leases WHERE name = ?", [name]);
          if (!row) {
            const inserted = await store.run(
              "INSERT INTO leases (name, holder, epoch, expires_at) VALUES (?, ?, 1, ?) ON CONFLICT (name) DO NOTHING",
              [name, holder, now + ttlMs],
            );
            if (inserted.changes === 0) {
              const winner = await store.get("SELECT * FROM leases WHERE name = ?", [name]);
              return { acquired: false, lease: winner ? toLease(winner) : null };
            }
            return { acquired: true, lease: { name, holder, epoch: 1, expiresAt: now + ttlMs } };
          }
          const current = toLease(row);
          if (current.holder === holder && current.expiresAt > now) {
            await store.run("UPDATE leases SET expires_at = ? WHERE name = ? AND epoch = ?", [
              now + ttlMs,
              name,
              current.epoch,
            ]);
            return { acquired: true, lease: { ...current, expiresAt: now + ttlMs } };
          }
          if (current.expiresAt > now) return { acquired: false, lease: current };
          const epoch = current.epoch + 1;
          const result = await store.run(
            "UPDATE leases SET holder = ?, epoch = ?, expires_at = ? WHERE name = ? AND epoch = ?",
            [holder, epoch, now + ttlMs, name, current.epoch],
          );
          if (result.changes === 0) return { acquired: false, lease: current };
          return { acquired: true, lease: { name, holder, epoch, expiresAt: now + ttlMs } };
        },
        { serializable: true },
      );
    },

    /**
     * Extends a lease we hold at `epoch`. False when it was lost (expired and taken over).
     * @param {string} name
     * @param {string} holder
     * @param {number} epoch
     * @param {number} ttlMs
     * @returns {Promise<boolean>}
     */
    async renew(name, holder, epoch, ttlMs) {
      return tx.run(
        async () => {
          const now = clock.now();
          const result = await store.run(
            "UPDATE leases SET expires_at = ? WHERE name = ? AND holder = ? AND epoch = ? AND expires_at > ?",
            [now + ttlMs, name, holder, epoch, now],
          );
          return result.changes === 1;
        },
        { serializable: true },
      );
    },

    /**
     * @param {string} name
     * @param {string} holder
     * @param {number} epoch
     */
    async release(name, holder, epoch) {
      const result = await store.run("UPDATE leases SET expires_at = 0 WHERE name = ? AND holder = ? AND epoch = ?", [
        name,
        holder,
        epoch,
      ]);
      return result.changes === 1;
    },
  };
}

/** @typedef {ReturnType<typeof createLeasesService>} LeasesService */
