/** @import { StatusInfo } from './types.d.ts' */

/** What a status change is about; `since` and `account` ride along. */
const STATUS_KEYS = /** @type {const} */ ([
  'status',
  'detail',
  'reason',
  'linked',
]);

/**
 * Whether two statuses say the same, so the second need not be announced or
 * recorded: the same status, detail, reason and linked device.
 *
 * @param {StatusInfo} a - One status
 * @param {StatusInfo} b - The other
 * @returns {boolean} True when nothing that matters changed
 */
export const sameStatus = (a, b) =>
  STATUS_KEYS.every(key => (a[key] ?? null) === (b[key] ?? null));
