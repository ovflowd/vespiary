import { conflict, isVespiaryError } from '#core/errors.mjs';

import { combined, rewrite, terminated } from './conflict-hunks.mjs';
import { markedConflicts } from './conflict-markers.mjs';

/** A worktree merge puts the job first. Keep target entries first, as in
 * replay. Only replace a whole file of pure additions to Markdown lists.
 * @param {string} root - Checkout
 * @param {{entries:string[],base:string}} merge - Conflicted stages and expected target
 * @returns {Promise<boolean>} Whether any conflict still needs attention
 */
export async function mergeLists(root, { entries, base }) {
  const files = Map.groupBy(entries, entry =>
    entry.slice(entry.indexOf('\t') + 1)
  );
  let pending = false;
  for (const [path, stages] of files) {
    if (
      !/\.md$/i.test(path) ||
      stages.length !== 3 ||
      !stages.every(entry => entry.startsWith('100644 '))
    ) {
      pending = true;
      continue;
    }
    try {
      await rewrite(root, path, async text => {
        let out = '';
        let cursor = 0;
        for (const [ours, middle, divider, theirs] of markedConflicts(text)) {
          const main = text.slice(divider.end, theirs.start);
          const incoming = text.slice(ours.end, middle.start);
          const after = text.slice(theirs.end);
          const merged = combined({ path, main, incoming, before: '', after });
          if (
            text.slice(theirs.start, theirs.end).trimEnd() !==
              `>>>>>>> ${base}` ||
            middle.end !== divider.start ||
            !merged ||
            !main.trim() ||
            !incoming.trim()
          ) {
            throw conflict('Ambiguous list edit');
          }
          out +=
            text.slice(cursor, ours.start) +
            terminated(merged, text.slice(ours.start, theirs.end));
          cursor = theirs.end;
        }
        return out + text.slice(cursor);
      });
    } catch (error) {
      if (!isVespiaryError(error) || error.code !== 'E_CONFLICT') {
        throw error;
      }
      pending = true;
    }
  }
  return pending;
}
