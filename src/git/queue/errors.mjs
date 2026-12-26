import { isVespiaryError } from '#core/errors.mjs';

/** @import {VespiaryError} from '#core/errors.mjs' */

/** A referenced record disappeared or changed before the operation.
 * @param {unknown} error - Store failure
 * @returns {error is VespiaryError} Whether the caller can handle it as a race */
export const missingOrConflict = error =>
  isVespiaryError(error) && ['E_NOT_FOUND', 'E_CONFLICT'].includes(error.code);
