/**
 * Finds where a quoted string or identifier ends; a doubled quote inside it
 * is an escaped quote.
 *
 * @param {string} sql - The statement
 * @param {number} start - The index of the opening quote
 * @returns {number} The index just past the closing quote
 */
const quotedEnd = (sql, start) => {
  const quote = sql[start];
  let index = start + 1;

  while (index < sql.length) {
    if (sql[index] !== quote) {
      index += 1;
    } else if (sql[index + 1] === quote) {
      index += 2;
    } else {
      return index + 1;
    }
  }

  return sql.length;
};

/**
 * Finds where a comment ends.
 *
 * @param {string} sql - The statement
 * @param {number} start - The index of the comment's first character
 * @param {string} terminator - What closes it: a newline, or the end of a block
 * comment
 * @returns {number} The index just past the comment
 */
const commentEnd = (sql, start, terminator) => {
  const end = sql.indexOf(terminator, start + 2);

  if (end === -1) {
    return sql.length;
  }

  return terminator === '\n' ? end : end + terminator.length;
};

/**
 * Finds where a literal (string, quoted identifier or comment) starting at
 * `index` ends, so its `?` characters are left alone.
 *
 * @param {string} sql - The statement
 * @param {number} index - The current position
 * @returns {number | null} The index just past the literal, or null when
 * none starts here
 */
const literalEnd = (sql, index) => {
  const pair = sql.slice(index, index + 2);

  if (sql[index] === "'" || sql[index] === '"') {
    return quotedEnd(sql, index);
  }

  if (pair === '--') {
    return commentEnd(sql, index, '\n');
  }

  if (pair === '/*') {
    let depth = 1;
    let cursor = index + 2;
    while (cursor < sql.length && depth > 0) {
      if (sql.startsWith('/*', cursor)) {
        depth += 1;
        cursor += 2;
      } else if (sql.startsWith('*/', cursor)) {
        depth -= 1;
        cursor += 2;
      } else {
        cursor += 1;
      }
    }
    return cursor;
  }

  if (sql[index] === '$' && !/[\w$\u0080-\uFFFF]/.test(sql[index - 1] ?? '')) {
    const delimiter = /^\$(?:[a-z_\u0080-\uFFFF][\w\u0080-\uFFFF]*)?\$/i.exec(
      sql.slice(index)
    )?.[0];
    if (delimiter) {
      const end = sql.indexOf(delimiter, index + delimiter.length);
      return end === -1 ? sql.length : end + delimiter.length;
    }
  }

  return null;
};

/**
 * Rewrites `?` placeholders to `$1..$n`, leaving string literals, quoted
 * identifiers and comments untouched.
 *
 * @param {string} sql - A statement with `?` placeholders
 * @returns {string} The statement with numbered placeholders
 */
export const toPostgresPlaceholders = sql => {
  let out = '';
  let count = 0;
  let index = 0;

  while (index < sql.length) {
    const end = literalEnd(sql, index);

    if (end !== null) {
      out += sql.slice(index, end);
      index = end;
    } else if (sql[index] === '?') {
      count += 1;
      out += `$${count}`;
      index += 1;
    } else {
      out += sql[index];
      index += 1;
    }
  }

  return out;
};
