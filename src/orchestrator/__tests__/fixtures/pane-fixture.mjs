import { readFileSync } from 'node:fs';

/**
 * Read a transcribed terminal capture with its styling restored.
 * @param {string} name - Fixture name
 * @returns {string}
 */
export const paneFixture = name =>
  readFileSync(
    new URL(`panes/${name}.txt`, import.meta.url),
    'utf8'
  ).replaceAll('\\x1b', '\x1b');
