import { isVespiaryError } from '#core/errors.mjs';
import { newId } from '#core/ids.mjs';
import { asCallerAgain } from '#services/people-basics.mjs';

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
