/**
 * @typedef {object} PatchLine
 * @property {'hunk' | 'add' | 'delete' | 'context' | 'note'} kind - A hunk
 * header, a line added, removed or kept, or git's `\ No newline` note
 * @property {number | null} old - Its number in the old file
 * @property {number | null} new - Its number in the new file
 * @property {string} text - The line without its sign
 */

const HUNK = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/u;

/**
 * The lines of a one-file unified diff with their old and new numbers. The
 * header before the first hunk is left out.
 *
 * @param {string} patch - `git diff` output for one file
 * @returns {PatchLine[]} The lines
 */
export const parsePatch = patch => {
  /** @type {PatchLine[]} */
  const lines = [];
  let old = 0;
  let next = 0;
  let inHunk = false;
  const raw = patch.endsWith('\n') ? patch.slice(0, -1) : patch;

  for (const line of raw ? raw.split('\n') : []) {
    const hunk = HUNK.exec(line);

    if (hunk) {
      old = Number(hunk[1]);
      next = Number(hunk[2]);
      inHunk = true;
      lines.push({ kind: 'hunk', old: null, new: null, text: line });
      continue;
    }

    if (!inHunk) {
      continue;
    }

    const sign = line.charAt(0);
    const text = line.slice(1);

    if (sign === '+') {
      lines.push({ kind: 'add', old: null, new: next, text });
      next += 1;
    } else if (sign === '-') {
      lines.push({ kind: 'delete', old, new: null, text });
      old += 1;
    } else if (sign === '\\') {
      lines.push({ kind: 'note', old: null, new: null, text: line });
    } else {
      lines.push({ kind: 'context', old, new: next, text });
      old += 1;
      next += 1;
    }
  }

  return lines;
};

/**
 * Why a patch with no hunk shows no lines, from its header: a move with no
 * edit, an empty file added or deleted, or a mode change.
 *
 * @param {string} patch - `git diff` output for one file, with no hunk
 * @returns {string} The sentence to show
 */
export const noLinesReason = patch => {
  if (/^(?:similarity index 100%|rename from )/mu.test(patch)) {
    return 'Moved with no changes.';
  }

  if (/^(?:new|deleted) file mode /mu.test(patch)) {
    return 'Empty file: no lines to show.';
  }

  if (/^old mode /mu.test(patch)) {
    return 'No line changes: only the file mode differs.';
  }

  return 'No line changes.';
};
