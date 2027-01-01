import { conflict } from '#core/errors.mjs';
import { openSealed } from '#services/sealed-values.mjs';

/** @import { Secrets } from '#core/types.d.ts' */
/** @import { Store } from '#store/types.d.ts' */

/** How many unreadable values a message names. */
const NAMED = 10;

/**
 * Opens every encrypted value of a copy, and refuses one that does not open.
 *
 * @param {Store} db - The copy, inside its transaction
 * @param {Secrets} secrets - The master key
 * @param {boolean} [accept] - Whether unreadable values may stay as they are
 * @returns {Promise<{ opened: number, unreadable: string[] }>} What opened
 */
export const verifySealed = async (db, secrets, accept) => {
  const result = await openSealed(db, secrets);
  const { opened, unreadable } = result;

  if (unreadable.length > 0 && !accept) {
    throw conflict(
      `the master key does not open ${unreadable.length} of ${opened + unreadable.length} encrypted values (${unreadable.slice(0, NAMED).join(', ')}). Is it the key of this database? If these are lost, --accept-unreadable takes them as they are.`
    );
  }

  return result;
};
