import { styleText } from "node:util";

import { stringify as stringifyYaml } from "yaml";

/**
 * Everything the CLI touches outside its own process state, so tests can run commands in-process.
 * @typedef {object} Io
 * @property {import('node:stream').Readable & { isTTY?: boolean }} stdin
 * @property {import('node:stream').Writable & { isTTY?: boolean }} stdout
 * @property {import('node:stream').Writable & { isTTY?: boolean }} stderr
 * @property {NodeJS.ProcessEnv} env
 * @property {string} cwd
 * @property {boolean} [interactive]   override TTY detection for prompts
 */

/** @returns {Io} */
export function processIo() {
  return { stdin: process.stdin, stdout: process.stdout, stderr: process.stderr, env: process.env, cwd: process.cwd() };
}

/**
 * Prompts only make sense when both ends are a terminal.
 * @param {Io} io
 */
export function isInteractive(io) {
  return io.interactive ?? Boolean(io.stdin.isTTY && io.stdout.isTTY);
}

/** @typedef {Parameters<typeof styleText>[0]} StyleFormat */

/**
 * @typedef {object} Column
 * @property {string} key
 * @property {string} [label]
 * @property {(row: any) => unknown} [get]
 * @property {'left' | 'right'} [align]
 * @property {number} [max]
 */

/**
 * @param {number | null | undefined} ms
 * @param {number} [now]
 */
export function formatTime(ms, now = Date.now()) {
  if (ms === null || ms === undefined) return "-";
  const delta = now - ms;
  const abs = Math.abs(delta);
  if (abs < 45_000) return delta >= 0 ? "just now" : "in a moment";
  // Round before choosing the unit, so 59m59s reads as 1h, not 60m.
  const minutes = Math.round(abs / 60_000);
  const hours = Math.round(abs / 3_600_000);
  const text = minutes < 60 ? `${minutes}m` : hours < 24 ? `${hours}h` : `${Math.round(abs / 86_400_000)}d`;
  return delta >= 0 ? `${text} ago` : `in ${text}`;
}

/**
 * Epoch-millisecond timestamps (`createdAt`, `since`, ...) as an ISO time plus the relative one, for human YAML.
 * @param {unknown} value
 * @param {string} [key]
 * @param {number} [now]
 * @returns {unknown}
 */
export function humanTimes(value, key = "", now = Date.now()) {
  if (Array.isArray(value)) return value.map((item) => humanTimes(item, "", now));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, humanTimes(item, name, now)]));
  }
  if (typeof value === "number" && value > 0 && /At$|^(at|since)$/.test(key)) {
    return `${new Date(value).toISOString()} (${formatTime(value, now)})`;
  }
  return value;
}

/** @param {number | null | undefined} value */
export function formatBytes(value) {
  if (value === null || value === undefined) return "-";
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let size = value;
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024;
    unit += 1;
  }
  return `${size.toFixed(unit === 0 ? 0 : 1)} ${units[unit]}`;
}

/** @param {unknown} value */
function cell(value) {
  if (value === null || value === undefined || value === "") return "-";
  if (Array.isArray(value)) return value.length ? value.join(",") : "-";
  if (typeof value === "object") return JSON.stringify(value);
  return String(value).replace(/\s+/g, " ");
}

/**
 * The CLI's single output layer: human text (colored only on a TTY) or stable JSON with `--json`.
 * @param {Io} io
 * @param {{ json?: boolean }} [options]
 */
export function createOutput(io, options = {}) {
  const json = Boolean(options.json);
  /**
   * @param {StyleFormat} format
   * @param {string} text
   * @param {NodeJS.WritableStream} [stream]
   */
  const style = (format, text, stream = io.stdout) => styleText(format, text, { stream });

  /** @param {string} text */
  const line = (text = "") => {
    io.stdout.write(`${text}\n`);
  };

  return {
    json,
    style,
    line,

    /**
     * With `--json` prints `data`; otherwise runs the human renderer (or prints `data` as YAML).
     * @template T
     * @param {T} data
     * @param {(data: T) => void} [human]
     */
    result(data, human) {
      if (json) {
        io.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
        return;
      }
      if (human) human(data);
      else this.yaml(data);
    },

    /** @param {unknown} value */
    yaml(value) {
      io.stdout.write(stringifyYaml(humanTimes(value), { lineWidth: 0 }));
    },

    /** @param {string} text */
    success(text) {
      if (!json) line(`${style("green", "✓")} ${text}`);
    },

    /** @param {string} text */
    info(text) {
      if (!json) line(text);
    },

    /** @param {string} text */
    warn(text) {
      io.stderr.write(`${style("yellow", "warning:", io.stderr)} ${text}\n`);
    },

    /** @param {string} text */
    error(text) {
      io.stderr.write(`${style("red", "error:", io.stderr)} ${text}\n`);
    },

    /**
     * @param {any[]} rows
     * @param {Column[]} columns
     * @param {{ empty?: string }} [tableOptions]
     */
    table(rows, columns, tableOptions = {}) {
      if (rows.length === 0) {
        line(style("dim", tableOptions.empty ?? "(none)"));
        return;
      }
      const matrix = rows.map((row) =>
        columns.map((column) => {
          const text = cell(column.get ? column.get(row) : row[column.key]);
          return column.max && text.length > column.max ? `${text.slice(0, column.max - 1)}…` : text;
        }),
      );
      const headers = columns.map((column) => (column.label ?? column.key).toUpperCase());
      const widths = headers.map((header, index) =>
        Math.max(header.length, ...matrix.map((cells) => /** @type {string} */ (cells[index]).length)),
      );
      /**
       * @param {string[]} cells
       */
      const render = (cells) =>
        cells
          .map((text, index) => {
            const width = /** @type {number} */ (widths[index]);
            return columns[index]?.align === "right" ? text.padStart(width) : text.padEnd(width);
          })
          .join("  ")
          .trimEnd();
      line(style("bold", render(headers)));
      for (const cells of matrix) line(render(cells));
    },

    /**
     * Aligned `key: value` lines.
     * @param {[string, unknown][]} pairs
     */
    pairs(pairs) {
      const width = Math.max(...pairs.map(([key]) => key.length));
      for (const [key, value] of pairs) line(`${style("dim", `${key}:`.padEnd(width + 1))} ${cell(value)}`);
    },
  };
}

/** @typedef {ReturnType<typeof createOutput>} Output */
