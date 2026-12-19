import { SGR } from './pane-lines.mjs';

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
    const width = cellWidth(line.replaceAll(SGR, '').trimEnd());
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

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
const wide =
  /[\p{Emoji_Presentation}\p{Script=Han}\p{Script=Hangul}\p{Script=Katakana}\p{Script=Hiragana}\uff01-\uff60\u3000-\u303f]|\ufe0f/u;

/**
 * Count terminal cells for joined lines when the snapshot has no dimensions.
 * @param {string} text - Printable text
 * @returns {number} Cell count
 */
export const cellWidth = text => {
  let width = 0;
  for (const { segment } of graphemes.segment(text)) {
    width += wide.test(segment) ? 2 : 1;
  }
  return width;
};

const palette = [
  '#767676',
  '#ff7979',
  '#85d98e',
  '#eacd75',
  '#85afff',
  '#d69dff',
  '#66d5dc',
  '#dedede',
  '#999999',
  '#ff9898',
  '#a7ffa7',
  '#fff196',
  '#a1c8ff',
  '#eebaff',
  '#99ffff',
  '#ffffff',
];
const levels = [0, 95, 135, 175, 215, 255];

/**
 * Resolve an xterm palette entry, including the colour cube and grey ramp.
 * @param {number} index - ANSI index
 * @returns {string} CSS colour
 */
const colour = index => {
  if (index < 16) {
    return palette[index];
  }
  if (index >= 232) {
    const grey = 8 + 10 * (index - 232);
    return `rgb(${grey} ${grey} ${grey})`;
  }
  const n = index - 16;
  return `rgb(${levels[Math.floor(n / 36)]} ${levels[Math.floor(n / 6) % 6]} ${levels[n % 6]})`;
};

/** @typedef {{fg?:string,bg?:string,bold?:boolean,dim?:boolean,underline?:boolean,inverse?:boolean}} Ink */

/**
 * Decode a standard or bright foreground or background.
 * @param {Ink} ink - Attributes to update
 * @param {number} code - SGR parameter
 */
const standardColour = (ink, code) => {
  const channel = (code >= 40 && code <= 49) || code >= 100 ? 'bg' : 'fg';
  if (code === 39 || code === 49) {
    delete ink[channel];
  }
  if (
    (code >= 30 && code <= 37) ||
    (code >= 40 && code <= 47) ||
    (code >= 90 && code <= 97) ||
    (code >= 100 && code <= 107)
  ) {
    ink[channel] = colour((code % 10) + (code >= 90 ? 8 : 0));
  }
};

const emphasis = new Map([
  [1, { bold: true }],
  [2, { dim: true }],
  [22, { bold: false, dim: false }],
  [4, { underline: true }],
  [24, { underline: false }],
  [7, { inverse: true }],
  [27, { inverse: false }],
]);

/**
 * Apply only supported rendition attributes, ignoring other terminal commands.
 * @param {Ink} current - Attributes in effect
 * @param {string} params - Numeric SGR arguments
 * @returns {Ink} Attributes for the following run
 */
const attributes = (current, params) => {
  let ink = { ...current };
  const codes = params.split(';').map(Number);
  for (let i = 0; i < codes.length; i++) {
    const code = codes[i];

    if (code === 0) {
      ink = {};
      continue;
    }
    Object.assign(ink, emphasis.get(code));
    if (code !== 38 && code !== 48) {
      standardColour(ink, code);
      continue;
    }
    const channel = code === 38 ? 'fg' : 'bg';
    const mode = codes[++i];
    if (mode === 5) {
      const index = codes[++i];
      if (index <= 255) {
        ink[channel] = colour(index);
      }
    } else if (mode === 2) {
      const rgb = codes.slice(i + 1, i + 4);
      i += 3;
      if (rgb.length === 3 && rgb.every(n => n <= 255)) {
        ink[channel] = `rgb(${rgb.join(' ')})`;
      }
    }
  }
  return ink;
};

/**
 * Carry SGR across tmux rows, retaining unchanged rows between frames.
 * @param {string[]} lines - Redacted replacement tail
 * @param {TerminalRow[]} [prefix] - Retained rows
 * @returns {TerminalRow[]} Renderable text runs and final attributes
 */
export const terminalRows = (lines, prefix = []) => {
  let ink = prefix.at(-1)?.ink ?? {};
  return prefix.concat(
    lines.map(line => {
      let start = 0;
      const runs = [];
      for (const match of line.matchAll(SGR)) {
        if (match.index > start) {
          runs.push({ text: line.slice(start, match.index), ink });
        }
        ink = attributes(ink, match[1]);
        start = match.index + match[0].length;
      }
      if (start < line.length) {
        runs.push({ text: line.slice(start), ink });
      }
      return { runs, ink };
    })
  );
};

/** @typedef {{runs:{text:string,ink:Ink}[],ink:Ink}} TerminalRow */

/**
 * Restore physical rows after tmux joins soft wraps for redaction.
 * @param {TerminalRow[]} rows - Joined logical lines
 * @param {number} columns - Pane width in terminal cells
 * @returns {TerminalRow[]} Unwrapped screen rows
 */
export const screenRows = (rows, columns) =>
  rows.flatMap(row => {
    if (row.runs.reduce((n, run) => n + run.text.length, 0) * 2 <= columns) {
      return [row];
    }
    /** @type {TerminalRow[]} */
    const parts = [];
    let cells = 0;
    let part = { runs: /** @type {TerminalRow['runs']} */ ([]), ink: row.ink };
    for (const { text, ink } of row.runs) {
      let start = 0;
      for (const { segment, index } of graphemes.segment(text)) {
        const width = wide.test(segment) ? 2 : 1;
        if (cells + width > columns) {
          if (index > start) {
            part.runs.push({ text: text.slice(start, index), ink });
          }
          parts.push(part);
          part = { runs: [], ink };
          start = index;
          cells = 0;
        }
        cells += width;
      }
      part.runs.push({ text: text.slice(start), ink });
    }
    return parts.length ? [...parts, part] : [row];
  });
