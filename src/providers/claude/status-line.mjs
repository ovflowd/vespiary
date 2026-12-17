import { join } from 'node:path';

import { z } from 'zod';

import { readJsonFile, writeJsonAtomic } from '#core/fs.mjs';

import { PRIVATE_FILE_MODE } from '../constants.mjs';
import { claudeStatusLineWindows } from '../usage-windows.mjs';
import { STATUS_LINE_INPUT_MAX } from './constants.mjs';

/** @import { Readable, Writable } from 'node:stream' */
/** @import { ObservedWindow, UsageWindow } from '../types.d.ts' */

/** The variable that names the status line's file in the session's env. */
export const STATUS_LINE_FILE_ENV = 'VESPIARY_STATUS_LINE_FILE';

/**
 * The status line's own entry point: Claude Code runs it on every refresh, so
 * it skips loading the CLI.
 */
export const STATUS_LINE_ENTRY = join(
  import.meta.dirname,
  'status-line-entry.mjs'
);

const savedSchema = z.object({
  observedAt: z.number().int().min(0),
  windows: z
    .array(
      z.object({
        kind: z.string().regex(/^[a-z][a-z0-9_]{0,39}$/),
        usedPercent: z.number().min(0).nullable(),
        resetsAt: z.number().int().min(0).nullable(),
        windowMinutes: z.number().int().positive().nullable(),
      })
    )
    .max(16),
});

/**
 * Reads what Claude Code pipes into a status line command, up to a limit.
 *
 * @param {Readable} stdin - The command's stdin
 * @returns {Promise<string>} The text read
 */
const readInput = async stdin => {
  let text = '';
  for await (const chunk of stdin) {
    text += String(chunk);
    if (text.length > STATUS_LINE_INPUT_MAX) {
      return '';
    }
  }

  return text;
};

/**
 * The status line text: how full the windows are, e.g. `5h 23% · week 41%`.
 *
 * @param {UsageWindow[]} windows - The windows
 * @returns {string} The line, empty without windows
 */
const describe = windows =>
  windows
    .filter(window => window.usedPercent !== null)
    .map(
      window =>
        `${window.kind === 'session' ? '5h' : 'week'} ${Math.round(Number(window.usedPercent))}%`
    )
    .join(' · ');

/**
 * `status-line-entry.mjs --out <file>`: the orchestrator's Claude Code status
 * line. It saves the `rate_limits` of the status line input (the session's
 * 5-hour and weekly windows) to `file` for the daemon, and prints them. It
 * never fails: a status line that errors would only show the error.
 *
 * @param {{ stdin: Readable, stdout: Writable, out: string, now?: number }}
 * options - The streams, the file and the time
 * @returns {Promise<number>} The exit code, always 0
 */
export const runStatusLine = async ({ stdin, stdout, out, now }) => {
  try {
    const text = await readInput(stdin);
    const input = JSON.parse(text);
    const windows = claudeStatusLineWindows(input?.rate_limits);
    if (windows.length > 0) {
      await writeJsonAtomic(
        out,
        { observedAt: now ?? Date.now(), windows },
        { mode: PRIVATE_FILE_MODE }
      );
    }

    stdout.write(`${describe(windows)}\n`);
  } catch {
    stdout.write('\n');
  }

  return 0;
};

/**
 * The usage windows the status line last saved, when the session runs with
 * one (`VESPIARY_STATUS_LINE_FILE` in its environment).
 *
 * @param {Record<string, string>} env - The session's environment
 * @returns {Promise<ObservedWindow[]>} The windows, empty when there are none
 */
export const readStatusLineWindows = async env => {
  const file = env[STATUS_LINE_FILE_ENV];
  if (!file) {
    return [];
  }

  const saved = await readJsonFile(file);
  const parsed = savedSchema.safeParse(saved);
  if (!parsed.success) {
    return [];
  }

  const { observedAt, windows } = parsed.data;

  return windows.map(window => ({ ...window, observedAt }));
};
