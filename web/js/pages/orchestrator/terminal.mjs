/**
 * The narrowest a terminal view is sized for, so a pane with only short lines
 * does not blow its font up.
 */
export const MIN_COLUMNS = 80;

/**
 * Past this the font stops shrinking and the view scrolls sideways instead.
 */
export const MAX_COLUMNS = 300;

/**
 * How close to the end, in pixels, still counts as following it: browsers
 * round scroll offsets, and a line or so of slack keeps a nudge of the wheel
 * from unpinning the view.
 */
export const PIN_SLACK_PX = 24;

/**
 * How many columns a terminal snapshot needs, from its longest line, so its
 * font can be sized to fit the card without wrapping.
 *
 * @param {string} text - The snapshot
 * @returns {number} Columns, between MIN_COLUMNS and MAX_COLUMNS
 */
export const terminalColumns = text => {
  let longest = 0;
  for (const line of text.split('\n')) {
    // Code points, not UTF-16 units, so box-drawing rules count once each.
    const width = [...line.trimEnd()].length;
    if (width > longest) {
      longest = width;
    }
  }

  return Math.min(MAX_COLUMNS, Math.max(MIN_COLUMNS, longest));
};

/**
 * Whether a scroll box sits at (or within a hair of) its end, so a refresh
 * should keep it there.
 *
 * @param {{ scrollTop: number, scrollHeight: number, clientHeight: number }}
 * box - The scroll box's metrics
 * @returns {boolean} True when it shows the end
 */
export const atEnd = ({ scrollTop, scrollHeight, clientHeight }) =>
  scrollHeight - scrollTop - clientHeight <= PIN_SLACK_PX;
