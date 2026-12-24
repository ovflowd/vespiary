import { scrubText } from '#core/scrub.mjs';
import { shellJoin } from '#core/shell.mjs';

/** @param {string[]} command - A check
 * @returns {string} Its command line, short enough for a title */
export const checkName = command => `\`${scrubText(shellJoin(command), 120)}\``;
