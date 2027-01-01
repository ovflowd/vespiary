import { isPageRead, readInLine } from '#store/page-reads.mjs';

/** @import { Logger } from 'pino' */

/** @type {Set<string>} */
const underWay = new Set();

/**
 * Saves when a session or token was last used, unless that is being saved
 * already. Pages read beside the writes, so until the first one is saved every
 * further request still finds the old time, and on a slow disk hundreds of
 * them would wait in line to save the same. A page does not wait for it at all:
 * the writes before it may take long.
 *
 * @param {Logger} log - Told when a page's note could not be saved
 * @param {string} id - The session or token
 * @param {() => Promise<unknown>} save - Saves it
 * @returns {Promise<void>}
 */
export const noteUse = async (log, id, save) => {
  if (underWay.has(id)) {
    return;
  }

  underWay.add(id);

  const beside = isPageRead();
  const saved = (async () => {
    try {
      // Aside: a note is nothing the page reads again, so it does not put the
      // rest of the page in line, as other writes do.
      await readInLine(save);
    } catch (error) {
      if (!beside) {
        throw error;
      }

      log.warn({ err: error }, 'could not note when a sign-in was last used');
    } finally {
      underWay.delete(id);
    }
  })();

  if (!beside) {
    await saved;
  }
};
