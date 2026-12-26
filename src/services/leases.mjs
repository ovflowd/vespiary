import { bindOperations } from '#core/operations.mjs';

import { SERIALIZABLE } from './constants.mjs';
import { escapeLike } from './utils.mjs';

/** @import { Row } from '#store/types.d.ts' */
/** @import { Lease, LeasesService, ServiceDeps, BoundOperations } from './types.d.ts' */

/**
 * Maps a `leases` row.
 *
 * @param {Row} row - The row
 * @returns {Lease} The lease
 */
const toLease = row => ({
  name: row.name,
  holder: row.holder,
  epoch: Number(row.epoch),
  expiresAt: Number(row.expires_at),
});

/**
 * The named lease as stored, or null when nobody ever took it.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string} name - The lease name
 * @returns {Promise<Lease | null>} The lease, or null when never taken
 */
const getLease = async ({ store }, name) => {
  const row = await store.get('SELECT * FROM leases WHERE name = ?', [name]);

  return row ? toLease(row) : null;
};

/**
 * Creates a lease nobody held yet, at epoch 1. A concurrent creator may win.
 *
 * @param {ServiceDeps} deps - The store
 * @param {Lease} lease - The lease to create
 * @returns {Promise<{ acquired: boolean, lease: Lease | null }>} The lease
 * and whether we got it
 */
const createLease = async (deps, lease) => {
  const inserted = await deps.store.run(
    'INSERT INTO leases (name, holder, epoch, expires_at) VALUES (?, ?, 1, ?) ON CONFLICT (name) DO NOTHING',
    [lease.name, lease.holder, lease.expiresAt]
  );

  if (inserted.changes > 0) {
    return { acquired: true, lease };
  }

  const winner = await getLease(deps, lease.name);

  return { acquired: false, lease: winner };
};

/**
 * Takes over an expired lease, bumping its epoch so the previous holder is
 * fenced off.
 *
 * @param {ServiceDeps} deps - The store
 * @param {Lease} current - The expired lease
 * @param {{ holder: string, expiresAt: number }} next - The new holder and
 * expiry
 * @returns {Promise<{ acquired: boolean, lease: Lease }>} The lease and
 * whether we got it
 */
const takeOver = async ({ store }, current, { holder, expiresAt }) => {
  const epoch = current.epoch + 1;
  const result = await store.run(
    'UPDATE leases SET holder = ?, epoch = ?, expires_at = ? WHERE name = ? AND epoch = ?',
    [holder, epoch, expiresAt, current.name, current.epoch]
  );

  if (result.changes === 0) {
    return { acquired: false, lease: current };
  }

  return {
    acquired: true,
    lease: { name: current.name, holder, epoch, expiresAt },
  };
};

/**
 * Takes the lease when it is free, expired, or already ours (then it is
 * renewed and keeps its epoch). A takeover bumps the epoch.
 *
 * @param {ServiceDeps} deps - The store, transactor and clock
 * @param {string} name - The lease name
 * @param {string} holder - Who wants it
 * @param {number} ttlMs - How long it lasts without a renewal
 * @returns {Promise<{ acquired: boolean, lease: Lease | null }>} The lease as
 * it now stands and whether `holder` has it
 */
const acquire = (deps, name, holder, ttlMs) =>
  deps.tx.run(async () => {
    const now = deps.clock.now();
    const expiresAt = now + ttlMs;
    const current = await getLease(deps, name);

    if (!current) {
      return createLease(deps, { name, holder, epoch: 1, expiresAt });
    }

    if (current.expiresAt > now && current.holder !== holder) {
      return { acquired: false, lease: current };
    }

    if (current.expiresAt <= now) {
      return takeOver(deps, current, { holder, expiresAt });
    }

    await deps.store.run(
      'UPDATE leases SET expires_at = ? WHERE name = ? AND epoch = ?',
      [expiresAt, name, current.epoch]
    );

    return { acquired: true, lease: { ...current, expiresAt } };
  }, SERIALIZABLE);

/**
 * Extends a lease held at `epoch`; fails when it was lost (expired and taken
 * over).
 *
 * @param {ServiceDeps} deps - The store, transactor and clock
 * @param {Omit<Lease, 'expiresAt'> & { ttlMs: number }} renewal - The lease
 * held, and how long it lasts from now
 * @returns {Promise<boolean>} Whether the lease is still held
 */
const renewLease = ({ store, tx, clock }, { name, holder, epoch, ttlMs }) =>
  tx.run(async () => {
    const now = clock.now();
    const result = await store.run(
      'UPDATE leases SET expires_at = ? WHERE name = ? AND holder = ? AND epoch = ? AND expires_at > ?',
      [now + ttlMs, name, holder, epoch, now]
    );

    return result.changes === 1;
  }, SERIALIZABLE);

/**
 * Gives a lease up so another holder can take it at once.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string} name - The lease name
 * @param {string} holder - Who holds it
 * @param {number} epoch - The epoch it is held at
 * @returns {Promise<boolean>} Whether it was still held
 */
const release = async ({ store }, name, holder, epoch) => {
  const result = await store.run(
    'UPDATE leases SET expires_at = 0 WHERE name = ? AND holder = ? AND epoch = ?',
    [name, holder, epoch]
  );

  return result.changes === 1;
};

/**
 * The leases whose name starts with a prefix, expired ones included: the last
 * holder of a claim still says who handled it.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string} prefix - The name prefix
 * @returns {Promise<Lease[]>} The leases
 */
const listLeases = async ({ store }, prefix) => {
  const pattern = `${escapeLike(prefix)}%`;
  const rows = await store.all(
    "SELECT * FROM leases WHERE name LIKE ? ESCAPE '\\' ORDER BY name",
    [pattern]
  );

  // LIKE ignores ASCII case on sqlite: the prefix itself is case-sensitive.
  return rows.map(toLease).filter(lease => lease.name.startsWith(prefix));
};

/**
 * Deletes a lease whose subject is gone, such as a closed request's claim.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string} name - The lease name
 * @returns {Promise<void>}
 */
const forget = async ({ store }, name) => {
  await store.run('DELETE FROM leases WHERE name = ?', [name]);
};

/**
 * Named TTL leases with a monotonically increasing epoch (fencing token):
 * leader election and other singletons. Every write is a compare-and-set,
 * run SERIALIZABLE on postgres with retries.
 *
 * @param {ServiceDeps} deps - The store, transactor and clock
 * @returns {BoundOperations<{ get: typeof getLease, acquire: typeof acquire,
 * release: typeof release, list: typeof listLeases, forget: typeof forget }> &
 * { renew: (name: string, holder: string, epoch: number, ttlMs: number) =>
 * Promise<boolean> }} The lease operations bound to these dependencies.
 */
export const createLeasesService = deps => ({
  ...bindOperations(deps, {
    get: getLease,
    acquire,
    release,
    list: listLeases,
    forget,
  }),

  /**
   * Extends a lease held at `epoch`; fails when it was lost (expired and
   * taken over).
   *
   * @param {string} name - The lease name
   * @param {string} holder - Who holds it
   * @param {number} epoch - The epoch it is held at
   * @param {number} ttlMs - How long it lasts from now
   * @returns {Promise<boolean>} Whether the lease is still held
   */
  renew: (name, holder, epoch, ttlMs) =>
    renewLease(deps, { name, holder, epoch, ttlMs }),
});
