/** @import {Store} from '#store/types.d.ts' */

/**
 * Read exact occurrence markers alongside the pre-upgrade history.
 * @param {Store} store - Shared database
 * @param {string} scope - Personal channel or push device
 * @param {string[]} [legacy] - Previously saved keys
 * @returns {Promise<string[]>} Unique delivered keys
 */
export const deliveryHistory = async (store, scope, legacy = []) => {
  const rows = await store.all(
    'SELECT occurrence FROM notification_delivery_markers WHERE scope = ?',
    [scope]
  );
  return [...new Set([...legacy, ...rows.map(row => String(row.occurrence))])];
};

/**
 * Append only newly acknowledged occurrences so lifetime history is never
 * rewritten. Call inside the transaction that records the outcome.
 * @param {Store} store - Shared database
 * @param {string} scope - Personal channel or push device
 * @param {Iterable<string>} keys - Acknowledged occurrence keys
 * @param {string|null} [device] - Cascade markers when the browser is removed
 */
export const rememberDelivery = async (store, scope, keys, device = null) => {
  const occurrences = [...new Set(keys)];
  // Stay below the parameter limits of both stores for large enrollments.
  for (let offset = 0; offset < occurrences.length; offset += 250) {
    const batch = occurrences.slice(offset, offset + 250);
    await store.run(
      `INSERT INTO notification_delivery_markers (scope, occurrence, device_id)
       VALUES ${batch.map(() => '(?, ?, ?)').join(', ')}
       ON CONFLICT (scope, occurrence) DO NOTHING`,
      batch.flatMap(key => [scope, key, device])
    );
  }
};
