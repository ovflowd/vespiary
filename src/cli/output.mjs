import { randomUUID } from 'node:crypto';
import { styleText } from 'node:util';

import { stringify as stringifyYaml } from 'yaml';

import { cutText, truncate } from '#core/text.mjs';

import {
  COLUMN_FORMATS,
  escapeControls,
  formatCell,
  humanTimes,
} from './format.mjs';

/**
 * @import { Column, CommandContext, Io, Output, StyleFormat }
 * from './types.d.ts'
 */

// Styled fragments can be interpolated into untrusted lines and table cells.
// Keep the CLI's own SGR prefixes distinct until all controls are escaped.
const STYLE_PREFIX = randomUUID();
const STYLE_PATTERN = new RegExp(`${STYLE_PREFIX}(?=[0-9;]+m)`, 'gu');
const SGR = '\u001b[';

/**
 * Restore only styling generated locally for this invocation.
 *
 * @param {string} text - Escaped output
 * @returns {string} Styled output
 */
const renderStyles = text => text.replaceAll(STYLE_PATTERN, SGR);

/**
 * The text of one table cell: the column's getter, field and formatter
 * applied, then cut to the column's maximum width.
 *
 * @param {any} row - The row object
 * @param {Column} column - The column
 * @returns {string} The cell text
 */
const cellText = (row, column) => {
  const raw = column.get ? column.get(row) : row[column.from ?? column.key];
  const value =
    column.format && column.format !== 'said'
      ? COLUMN_FORMATS[column.format](raw)
      : raw;
  const text = formatCell(value);

  if (!column.max || text.length <= column.max) {
    return text;
  }
  // A message says that it is cut, since half of one reads like a whole one.
  return column.format === 'said'
    ? cutText(text, column.max)
    : truncate(text, column.max);
};

/**
 * Lays rows out as aligned text lines, headers first.
 *
 * @param {any[]} rows - The row objects
 * @param {readonly Column[]} columns - The columns to show
 * @returns {{ header: string, lines: string[] }} The header line and the row
 * lines
 */
const tableLines = (rows, columns) => {
  const matrix = rows.map(row => columns.map(column => cellText(row, column)));
  const headers = columns.map(column =>
    (column.label ?? column.key).toUpperCase()
  );
  const widths = headers.map((header, index) =>
    Math.max(header.length, ...matrix.map(cells => cells[index]?.length ?? 0))
  );

  /**
   * One line of padded cells.
   *
   * @param {string[]} cells - The cell texts of a row
   * @returns {string} The aligned line
   */
  const render = cells =>
    cells
      .map((text, index) =>
        columns[index]?.align === 'right'
          ? text.padStart(widths[index] ?? 0)
          : text.padEnd(widths[index] ?? 0)
      )
      .join('  ')
      .trimEnd();

  return { header: render(headers), lines: matrix.map(render) };
};

/**
 * Prints rows as an aligned table with a bold header, or a dim placeholder
 * when there are none.
 *
 * @param {Pick<Output, 'line' | 'style'>} write - The output's line and style
 * @param {any[]} rows - The row objects
 * @param {readonly Column[]} columns - The columns to show
 * @param {string} empty - What to print without rows
 * @returns {void}
 */
const printTable = ({ line, style }, rows, columns, empty) => {
  if (rows.length === 0) {
    line(style('dim', empty));

    return;
  }

  const { header, lines } = tableLines(rows, columns);

  line(style('bold', header));

  for (const text of lines) {
    line(text);
  }
};

/**
 * Prints aligned `key: value` lines.
 *
 * @param {Pick<Output, 'line' | 'style'>} write - The output's line and style
 * @param {[string, unknown][]} pairs - The keys and their values
 * @returns {void}
 */
const printPairs = ({ line, style }, pairs) => {
  const width = Math.max(...pairs.map(([key]) => key.length));

  for (const [key, value] of pairs) {
    line(`${style('dim', `${key}:`.padEnd(width + 1))} ${formatCell(value)}`);
  }
};

/**
 * Defer styling of fragments until the whole line has been escaped.
 * An explicit stream means the caller will write directly to it.
 *
 * @param {Io} io - Process streams
 * @returns {Output['style']} The style formatter
 */
const outputStyle = io => (format, text, stream) => {
  const styled = styleText(format, escapeControls(text), {
    stream: stream ?? io.stdout,
  });
  return stream ? styled : styled.replaceAll(SGR, STYLE_PREFIX);
};

/**
 * Creates the CLI's single output layer: human text (colored only on a TTY)
 * or stable JSON with `--json`.
 *
 * @param {Io} io - Where to write
 * @param {{ json?: boolean }} [options] - Whether `--json` was given
 * @returns {Output} The output layer
 */
export const createOutput = (io, options = {}) => {
  const json = Boolean(options.json);

  const style = outputStyle(io);

  /**
   * Writes one line to stdout.
   *
   * @param {string} [text] - The line, without its newline
   * @returns {void}
   */
  const line = (text = '') => {
    io.stdout.write(`${renderStyles(escapeControls(text))}\n`);
  };

  /**
   * Prints a value as YAML, with readable timestamps.
   *
   * @param {unknown} value - The value
   * @param {(text: string) => string} [shown] - Changes the text before it is
   * printed
   * @returns {void}
   */
  const yaml = (value, shown = text => text) => {
    io.stdout.write(shown(stringifyYaml(humanTimes(value), { lineWidth: 0 })));
  };

  /**
   * Writes a labelled message to stderr.
   *
   * @param {StyleFormat} color - The label color
   * @param {string} label - The label, such as `error:`
   * @param {string} text - The message
   * @returns {void}
   */
  const report = (color, label, text) => {
    io.stderr.write(
      `${style(color, label, io.stderr)} ${escapeControls(text)}\n`
    );
  };

  return {
    json,
    style,
    line,
    yaml,
    /**
     * With `--json` prints `data`; otherwise runs the human renderer, or
     * prints `data` as YAML without one.
     *
     * @template T
     * @param {T} data - The command's result
     * @param {(data: T) => void} [human] - Prints it for people
     * @returns {void}
     */
    result(data, human) {
      if (json) {
        io.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
      } else if (human) {
        human(data);
      } else {
        yaml(data);
      }
    },
    /**
     * Prints a check-marked line, unless `--json`.
     *
     * @param {string} text - What succeeded
     * @returns {void}
     */
    success(text) {
      if (!json) {
        line(`${style('green', '✓')} ${text}`);
      }
    },
    /**
     * Prints a plain line, unless `--json`.
     *
     * @param {string} text - The information
     * @returns {void}
     */
    info(text) {
      if (!json) {
        line(text);
      }
    },
    /**
     * Prints a warning to stderr.
     *
     * @param {string} text - The warning
     * @returns {void}
     */
    warn(text) {
      report('yellow', 'warning:', text);
    },
    /**
     * Prints an error to stderr.
     *
     * @param {string} text - The error
     * @returns {void}
     */
    error(text) {
      report('red', 'error:', text);
    },
    /**
     * Prints rows as an aligned table.
     *
     * @param {any[]} rows - The row objects
     * @param {readonly Column[]} columns - The columns to show
     * @param {{ empty?: string }} [tableOptions] - What to print without rows
     * @returns {void}
     */
    table(rows, columns, tableOptions = {}) {
      printTable(
        { line, style },
        rows,
        columns,
        tableOptions.empty ?? '(none)'
      );
    },
    /**
     * Prints aligned `key: value` lines.
     *
     * @param {[string, unknown][]} pairs - The keys and their values
     * @returns {void}
     */
    pairs(pairs) {
      printPairs({ line, style }, pairs);
    },
  };
};

/**
 * Writes a line that is not the result: stdout normally, stderr with
 * `--json` so stdout stays one JSON document.
 *
 * @param {CommandContext} ctx - The command context
 * @param {string} text - The line
 * @returns {void}
 */
export const tell = (ctx, text) => {
  if (ctx.out.json) {
    ctx.io.stderr.write(`${renderStyles(escapeControls(text))}\n`);
  } else {
    ctx.out.line(text);
  }
};
