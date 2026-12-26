/**
 * Escapes a table cell.
 *
 * @param {string} text - The cell's text
 * @returns {string} The text, safe inside a table
 */
export const escapeTablePipes = text => text.replaceAll('|', String.raw`\|`);

/**
 * A Markdown table with aligned columns, as the formatter writes them.
 *
 * @param {string[]} header - The column names
 * @param {string[][]} rows - The rows
 * @param {number} [extraWidth] - Padding width for cells beyond the header
 * @returns {string} The table
 */
export const markdownTable = (header, rows, extraWidth = 0) => {
  const widths = header.map((name, column) =>
    Math.max(3, name.length, ...rows.map(row => (row[column] ?? '').length))
  );
  /**
   * One row with its cells padded.
   *
   * @param {string[]} cells - The cells
   * @returns {string} The row
   */
  const line = cells =>
    `| ${cells.map((text, column) => text.padEnd(widths[column] ?? extraWidth)).join(' | ')} |`;

  return [
    line(header),
    line(widths.map(width => '-'.repeat(width))),
    ...rows.map(line),
  ].join('\n');
};
