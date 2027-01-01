import { cutMark, cutStart, cutText } from '#web/lib/cut.mjs';

/**
 * Collapses every run of whitespace, newlines included, into one space.
 *
 * @param {string} text - Text over any number of lines
 * @returns {string} The text on one line, trimmed
 */
export const collapseWhitespace = text => text.replaceAll(/\s+/g, ' ').trim();

/**
 * Cuts a name or a title to `limit` characters, the last one an ellipsis. A
 * message, an error, a reason or a next step goes through `cutText`, which
 * says that it is cut and by how much.
 *
 * @param {string} text - Text to shorten
 * @param {number} limit - Longest result
 * @returns {string} The text, cut when longer than `limit`
 */
export const truncate = (text, limit) =>
  text.length > limit
    ? // Never half an emoji.
      `${text.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, '')}…`
    : text;

/** Cutting a message is shared with the dashboard. */
export { cutMark, cutStart, cutText };

/**
 * What JSON leaves as it is but a reader may take for a line break, not see, or
 * see in another order: control, separator, bidi and invisible characters.
 */
const UNSEEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/gu;

/**
 * @param {string} char - A character nobody sees
 * @returns {string} Its code units, as JSON escapes them
 */
const writtenOut = char =>
  Array.from(
    { length: char.length },
    (_, index) => `\\u${char.charCodeAt(index).toString(16).padStart(4, '0')}`
  ).join('');

/**
 * Text somebody else wrote as a JSON string on one line, for a prompt or an
 * answer that an agent reads. The text can neither end its quotes nor pass for
 * a line around them, and `JSON.parse` gives it back unchanged.
 *
 * @param {string | object} value - The text, or a record that holds some
 * @returns {string} One line of JSON
 */
export const quoteData = value =>
  JSON.stringify(value).replaceAll(UNSEEN, writtenOut);

/** What lays text out, and what emoji are put together with. */
const LAYOUT = new Set(['\n', '\r', '\t', '\u200d', '\ufe0e', '\ufe0f']);

/**
 * Text a person reads before they agree to it: what they would not see is
 * written out, as `\u202e`.
 *
 * @param {string} text - Text somebody else may have written
 * @returns {string} It, with its lines
 */
export const showUnseen = text =>
  text.replaceAll(UNSEEN, char => (LAYOUT.has(char) ? char : writtenOut(char)));

/**
 * @param {string} text - Text somebody else wrote
 * @returns {string} It on one line, without what a reader may not see or may
 * see in another order
 */
export const onOneLine = text =>
  text.replaceAll(UNSEEN, ' ').replaceAll(/\s+/g, ' ').trim();

/**
 * Text somebody else wrote over several lines, as a prompt quotes it: every
 * line starts with `> `, so none passes for a line around it.
 *
 * @param {string} text - The text
 * @returns {string} The quoted lines
 */
export const quoteLines = text =>
  text
    .split(/\r\n|[\n\v\f\r\u0085\u2028\u2029]/)
    .map(line => `> ${line}`)
    .join('\n');

/**
 * @param {string} text - A name somebody else can have chosen
 * @returns {boolean} Whether it holds a character that `quoteData` writes out
 */
export const hasUnseen = text => text.search(UNSEEN) >= 0;

/**
 * Names by id, for showing references to projects, people or accounts.
 *
 * @param {Array<{ id: string, name: string }>} items - Entities with a name
 * @returns {Map<string, string>} Id → name
 */
export const namesById = items =>
  new Map(items.map(item => [item.id, item.name]));

/**
 * Parses JSON, or gives null for an empty or non-JSON string.
 *
 * @param {string} text - The text, such as a response body
 * @returns {any} The parsed value, or null
 */
export const parseJsonOrNull = text => {
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return null;
  }
};

/** @param {string} text - Name from outside
 * @returns {string} The name without signs that make a link or a format in a chat */
export const withoutMarks = text => text.replaceAll(/[*`[\]]/g, '');
