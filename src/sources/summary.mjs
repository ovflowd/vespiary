import { SUMMARY_FILES, SUMMARY_RESERVE_CHARS } from './constants.mjs';

/** @import { ChangeSet, FileChange, ChangeSummary } from './types.d.ts' */

/**
 * A code span holding `text` as it is: Markdown inside it stays literal, and
 * the backtick run around it is longer than any inside.
 *
 * @param {string} text - The text, a path or a title
 * @returns {string} The code span
 */
export const codeSpan = text => {
  const runs = text.match(/`+/gu) ?? [];
  const fence = '`'.repeat(Math.max(0, ...runs.map(run => run.length)) + 1);
  const pad =
    text.startsWith('`') ||
    text.endsWith('`') ||
    (text.startsWith(' ') && text.endsWith(' '))
      ? ' '
      : '';

  return `${fence}${pad}${text}${pad}${fence}`;
};

const VERBS = { add: 'add', modify: 'change', delete: 'delete' };

/**
 * One change's line of an approval.
 *
 * @param {FileChange} change - The change
 * @returns {string} The line
 */
const changeLine = change =>
  `${VERBS[change.action]}: ${codeSpan(change.path)}`;

/**
 * The change list of an approval, within `maxChars`. Each line says what
 * happens in a word and shows the path as a code span, so Markdown in the
 * dashboard or a chat never turns a name into a link or a delete into a
 * bullet like an add's. Every delete is listed, first: a delete that does
 * not fit is held back, moved to `skipped`, so nothing is deleted that the
 * approver was not shown. Added and modified files are listed up to
 * SUMMARY_FILES, then counted, with where the whole list is.
 *
 * @param {ChangeSet} set - The change set
 * @param {number} maxChars - Room for the list
 * @returns {ChangeSummary} The list, and the change set
 * the approval covers
 */
export const describeChanges = (set, maxChars) => {
  const puts = set.changes.filter(change => change.action !== 'delete');
  const deletes = set.changes.filter(change => change.action === 'delete');
  const budget = maxChars - SUMMARY_RESERVE_CHARS;
  /**
   * @param {number} count - Number of deletions covered by this approval
   * @returns {string} The summary line for planned writes and deletions.
   */
  const counts = count => `${puts.length} to add or change, ${count} to delete`;
  const heading = counts(deletes.length);
  const lines = [heading];
  let used = heading.length;

  /**
   * Count the newline that precedes each line after the heading.
   *
   * @param {string} line - The line
   * @param {number} limit - The room
   * @returns {boolean} Whether it was added
   */
  const add = (line, limit) => {
    if (used + 1 + line.length > limit) {
      return false;
    }

    lines.push(line);
    used += 1 + line.length;

    return true;
  };
  const listed = deletes.filter(change => add(changeLine(change), budget));
  const heldBack = deletes.filter(change => !listed.includes(change));

  if (heldBack.length > 0) {
    lines[0] = counts(listed.length);
    add(
      `(${heldBack.length} more deletes held back: too many to list)`,
      maxChars
    );
  }

  const shown = puts
    .slice(0, SUMMARY_FILES)
    .filter(change => add(changeLine(change), budget));

  if (shown.length < puts.length) {
    add(
      `… and ${puts.length - shown.length} more added or changed, every one listed under Write-backs on the Projects page`,
      maxChars
    );
  }

  for (const skipped of set.skipped.slice(0, SUMMARY_FILES)) {
    add(`not written: ${codeSpan(skipped.path)} (${skipped.reason})`, maxChars);
  }

  return {
    text: lines.join('\n'),
    set: {
      changes: [...puts, ...listed],
      skipped: [
        ...set.skipped,
        ...heldBack.map(change => ({
          path: change.path,
          reason: 'delete not listed in the approval',
        })),
      ],
    },
  };
};
