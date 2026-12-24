import { conflict } from '#core/errors.mjs';

/** The markers of one conflict in their order. Git puts a label after the outer
 * ones. */
const ORDER = [/^<{7} /, /^\|{7}(?: |\r?\n)/, /^={7}\r?\n/, /^>{7} /];

/** Find the conflicts line by line. The work can hold any number of lines that
 * look like a marker, so the first one out of order ends the search.
 * @param {string} text - Git diff3 style
 * @returns {{start:number,end:number}[][]} The marker lines of each conflict */
export function markedConflicts(text) {
  const conflicts = [];
  /** @type {{start:number,end:number}[]} */
  let open = [];
  const markers = text.matchAll(/^(?:<{7}|\|{7}|={7}|>{7})(?!\S)[^\n]*\n?/gm);
  for (const { 0: line, index } of markers) {
    if (!ORDER[open.length].test(line)) {
      throw conflict(
        open.length
          ? 'Ambiguous nested conflict markers'
          : 'Unsupported conflict markers'
      );
    }
    open.push({ start: index, end: index + line.length });
    if (open.length === ORDER.length) {
      conflicts.push(open);
      open = [];
    }
  }
  if (open.length || !conflicts.length) {
    throw conflict('Unsupported conflict markers');
  }
  return conflicts;
}

/** @param {string} text - A file
 * @param {number} end - Where a conflict starts
 * @returns {string} The three lines before it */
export function linesBefore(text, end) {
  let start = end;
  for (let i = 0; i < 4 && start >= 0; i++) {
    start = start > 0 ? text.lastIndexOf('\n', start - 1) : -1;
  }
  return text.slice(start + 1, end);
}
