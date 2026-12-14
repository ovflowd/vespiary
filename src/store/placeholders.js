/**
 * Rewrites `?` placeholders to `$1..$n`, leaving string literals, quoted identifiers and comments untouched.
 * @param {string} sql
 */
export function toPostgresPlaceholders(sql) {
  let out = "";
  let index = 0;
  let i = 0;
  while (i < sql.length) {
    const char = sql[i];
    if (char === "'" || char === '"') {
      const end = findClosingQuote(sql, i, char);
      out += sql.slice(i, end);
      i = end;
    } else if (char === "-" && sql[i + 1] === "-") {
      const end = sql.indexOf("\n", i);
      const stop = end === -1 ? sql.length : end;
      out += sql.slice(i, stop);
      i = stop;
    } else if (char === "/" && sql[i + 1] === "*") {
      const end = sql.indexOf("*/", i + 2);
      const stop = end === -1 ? sql.length : end + 2;
      out += sql.slice(i, stop);
      i = stop;
    } else if (char === "?") {
      index += 1;
      out += `$${index}`;
      i += 1;
    } else {
      out += char;
      i += 1;
    }
  }
  return out;
}

/**
 * @param {string} sql
 * @param {number} start
 * @param {string} quote
 */
function findClosingQuote(sql, start, quote) {
  let i = start + 1;
  while (i < sql.length) {
    if (sql[i] === quote) {
      if (sql[i + 1] === quote) {
        i += 2;
        continue;
      }
      return i + 1;
    }
    i += 1;
  }
  return sql.length;
}
