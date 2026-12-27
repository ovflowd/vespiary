/** @typedef {[string,string]} Pair */
/** Split on the first equals sign only. Leave malformed lines editable.
 * @param {string} text - Pasted assignments
 * @returns {Pair[]} Names and literal values
 */
export const assignments = text =>
  text
    .split(/\r\n?|\n/)
    .filter(line => line.trim())
    .map(line => {
      const at = line.indexOf('=');
      return at < 0
        ? ['', line]
        : [line.slice(0, at).trim(), line.slice(at + 1)];
    });

/** @param {string[]} names - Names including pending edits
 * @param {boolean} references - MCP servers require uppercase identifiers
 * @returns {Array<string|undefined>} Inline name errors
 */
function nameErrors(names, references) {
  const valid = references ? /^[A-Z_][A-Z_0-9]*$/ : /^[A-Za-z_][A-Za-z_0-9]*$/;
  const seen = new Set();
  return names.map(name => {
    if (!valid.test(name)) {
      return references
        ? 'Use uppercase letters, digits and underscores. Start with a letter or underscore.'
        : 'Use letters, digits and underscores. Start with a letter or underscore.';
    }
    if (seen.has(name)) {
      return 'This name is already in use.';
    }
    seen.add(name);
    return undefined;
  });
}

/** @typedef {{renames:Record<string,string>, pasted:Pair[], entry:Pair}} BufferState */

/** Restore incomplete names without copying saved values into the buffer.
 * @param {Record<string,string>} value - Environment map
 * @param {string} text - Unfinished entries
 * @param {boolean} references - MCP name rules
 * @returns {{saved:Pair[],rows:Pair[],errors:(string|undefined)[],blank:boolean,entry:Pair}} Editable state
 */
export function environmentRows(value, text, references) {
  /** @type {BufferState} */
  const buffer = text
    ? JSON.parse(text)
    : { renames: {}, pasted: [], entry: ['', ''] };
  const saved = Object.entries(value);
  /** @type {Pair[]} */
  const rows = saved.map(([key, item]) => [
    Object.hasOwn(buffer.renames, key) ? buffer.renames[key] : key,
    item,
  ]);
  rows.push(...buffer.pasted);
  const last = rows.length;
  rows.push(buffer.entry);
  const errors = nameErrors(
    rows.map(([name]) => name),
    references
  );
  // Mark the edited row even when it precedes the original name.
  for (const [index, [key]] of saved.entries()) {
    if (
      Object.hasOwn(buffer.renames, key) &&
      rows.some(([name], i) => i !== index && name === rows[index][0])
    ) {
      errors[index] = 'This name is already in use.';
    }
  }
  const blank = !buffer.entry.some(Boolean);
  if (blank) {
    errors[last] = undefined;
  }
  return { saved, rows, errors, blank, entry: buffer.entry };
}

/** Keep duplicate and invalid names out of the map until corrected.
 * @param {Pair[]} items - Existing rows and pasted additions
 * @param {Pair} entry - Unfinished add row
 * @param {Pair[]} base - Saved keys after any removal
 * @param {boolean} references - MCP name rules
 * @returns {{pending:string,next:Record<string,string>}} Pending edits and environment
 */
export function environmentEdit(items, entry, base, references) {
  const invalid = nameErrors(
    items.map(([name]) => name),
    references
  ).some(Boolean);
  const renames = invalid
    ? Object.fromEntries(
        base.flatMap(([key], i) =>
          key === items[i][0] ? [] : [[key, items[i][0]]]
        )
      )
    : {};
  const pasted = invalid ? items.slice(base.length) : [];
  const pending =
    invalid || entry.some(Boolean)
      ? JSON.stringify({ renames, pasted, entry })
      : '';
  const next = invalid ? base.map(([key], i) => [key, items[i][1]]) : items;
  return { pending, next: Object.fromEntries(next) };
}
