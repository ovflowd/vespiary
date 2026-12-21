/** @typedef {{columns:number,rows:number}} ConsoleSize */

/**
 * Round down to whole cells and bound the work tmux can be asked to do.
 * @param {number} columns - Available character widths
 * @param {number} rows - Available line heights
 * @returns {ConsoleSize} Requested window
 */
export const consoleSize = (columns, rows) => ({
  columns: Math.min(240, Math.max(80, Math.floor(columns))),
  rows: Math.min(80, Math.max(24, Math.floor(rows))),
});
