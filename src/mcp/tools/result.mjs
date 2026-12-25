import { cutStart, cutText } from '#core/text.mjs';

/** @import { ToolResult } from '../types.d.ts' */

/**
 * A tool result.
 *
 * @param {string} text - The model-friendly summary
 * @param {Record<string, unknown>} [data] - The structured result
 * @returns {ToolResult} The result
 */
export const result = (text, data = {}) => ({ text, data });

/**
 * Cuts a text to a length and says so, as every message of Vespiary does.
 *
 * @param {string | null | undefined} value - The text
 * @param {number} max - The most characters of the result
 * @param {Parameters<typeof cutText>[2]} [options] - Where the whole text is,
 * and how to quote what stays
 * @returns {string} The text, or its start and ` … (cut, N more characters)`
 */
export const clip = (value, max, options) => cutText(value ?? '', max, options);

/**
 * Keeps the end of a long text (logs).
 *
 * @param {string} text - The text
 * @param {number} max - The most characters of the result
 * @returns {string} The text, or `(cut, N characters before) … ` and its end
 */
export const clipStart = (text, max) => cutStart(text, max);

/**
 * A time as an ISO string.
 *
 * @param {number | null | undefined} at - The time in ms
 * @returns {string | null} The ISO string, or null
 */
export const isoTime = at =>
  at === null || at === undefined ? null : new Date(at).toISOString();
