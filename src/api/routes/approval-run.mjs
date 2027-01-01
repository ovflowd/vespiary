import { forbidden, isVespiaryError } from '#core/errors.mjs';
import { newId } from '#core/ids.mjs';
import { asCallerAgain } from '#services/people-basics.mjs';

import { hasAction, refusal } from '../auth/rights.mjs';
import { assertSwitch } from '../auth/token-boxes.mjs';

/** @import { Auth } from '../types.d.ts' */

/** What a batch action takes somewhere before any of it is looked at. */
const BATCH_TAKES = /** @type {const} */ ({
  choose: ['steer'],
  land: ['steer', 'land'],
  cancel: ['manage'],
});

/**
 * As for one approval: whoever may nowhere is refused, not skipped.
 *
 * @param {Auth} auth - Caller
 * @param {string} action - The batch action
 * @returns {void}
 * @throws {VespiaryError} `E_FORBIDDEN` for one who may decide none of them
 */
export function assertTakes(auth, action) {
  const takes = BATCH_TAKES[/** @type {'choose'} */ (action)] ?? [];
  const missing = takes.find(permission => !hasAction(auth, permission));
  if (missing) {
    throw forbidden(refusal(auth, missing));
  }
  // Approvals: Write lends `approve` alone; deciding many also takes Jobs.
  if (['choose', 'land', 'review'].includes(action)) {
    assertSwitch(auth, 'jobs:write');
  }
}

/**
 * @param {string[]} ids - Selected ids or refs
 * @param {(id:string,batch:string)=>Promise<string>} apply - Decide one request
 * @returns {Promise<{ batch: string, decided: string[], skipped: { id: string, reason: string }[] }>}
 * Completed decisions and the reasons other selections were skipped.
 */
export async function runBatch(ids, apply) {
  const batch = newId('batch');
  const decided = [];
  const skipped = [];
  for (const id of new Set(ids)) {
    try {
      const ref = await asCallerAgain(() => apply(id, batch));
      decided.push(ref);
    } catch (error) {
      if (
        !isVespiaryError(error) ||
        ![
          'E_CONFLICT',
          'E_CONFIRM',
          'E_FORBIDDEN',
          'E_INVALID',
          'E_NOT_FOUND',
        ].includes(error.code)
      ) {
        throw error;
      }
      skipped.push({ id, reason: error.message });
    }
  }
  return { batch, decided, skipped };
}
