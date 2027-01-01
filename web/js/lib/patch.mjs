import { visibleSource } from './visible-text.mjs';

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
 * header before the first hunk is left out. Somebody approves what these show,
 * so nothing in them hides or reorders text.
 *
 * @param {string} patch - `git diff` output for one file
 * @returns {PatchLine[]} The lines
 */
export const parsePatch = patch => {
  /** @type {PatchLine[]} */
  const lines = [];
  let old = 0;
  let next = 0;
  // A standalone patch fragment has signs but no file or line numbers.
  const fragment =
    /^[+-]/u.test(patch) && !/^(?:--- |\+\+\+ |@@ )/mu.test(patch);
  let inHunk = fragment;
  const shown = visibleSource(patch);
  const raw = shown.endsWith('\n') ? shown.slice(0, -1) : shown;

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
      lines.push({ kind: 'add', old: null, new: fragment ? null : next, text });
      next += 1;
    } else if (sign === '-') {
      lines.push({
        kind: 'delete',
        old: fragment ? null : old,
        new: null,
        text,
      });
      old += 1;
    } else if (sign === '\\') {
      lines.push({ kind: 'note', old: null, new: null, text: line });
    } else {
      lines.push({
        kind: 'context',
        old: fragment ? null : old,
        new: fragment ? null : next,
        text,
      });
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

/**
 * A replay may include the log of several commits, even for one path.
 * Only unprefixed Git headers separate files, never text inside a hunk.
 * @param {string} diff - Stored replay output
 * @returns {{commit:string,path:string,patch:string,binary:boolean}[]} File patches in order
 */
export function replayPatches(diff) {
  const files = [];
  let commit = '';
  for (const patch of diff.split(/^(?=diff --git |commit [0-9a-f]+ )/mu)) {
    if (patch.startsWith('commit ')) {
      commit = patch.slice(7).trimEnd();
      continue;
    }
    if (!patch.trim()) {
      continue;
    }
    const header = patch.split('\n@@ ', 1)[0];
    const path =
      /^\+\+\+ b\/(.+)/mu.exec(header)?.[1] ??
      /^--- a\/(.+)/mu.exec(header)?.[1] ??
      /^rename to (.+)/mu.exec(header)?.[1] ??
      /^diff --git a\/.*? b\/(.+)/mu.exec(header)?.[1] ??
      /^diff --git (.+)/mu.exec(header)?.[1] ??
      'Changes';
    files.push({
      commit,
      path: path.trimEnd(),
      patch,
      binary: /^(?:Binary files |GIT binary patch)/mu.test(header),
    });
    commit = '';
  }
  return files;
}
