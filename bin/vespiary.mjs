#!/usr/bin/env node
import { run } from '#cli/index.mjs';

/**
 * Ends the process at once. Only this entry point may, so the CLI and the
 * daemon get it passed in.
 *
 * @param {number} code - The exit status
 * @returns {never} Never returns
 */
const exit = code => process.exit(code);

try {
  await run(process.argv, { exit });
} catch (error) {
  console.error(
    `vespiary: ${error instanceof Error ? error.message : String(error)}`
  );
  process.exitCode = 1;
}
