#!/usr/bin/env node

/**
 * Ends the process at once. Only this entry point may, so the CLI and the
 * daemon get it passed in.
 *
 * @param {number} code - The exit status
 * @returns {never} Never returns
 */
const exit = code => process.exit(code);

try {
  if (
    process.env.VESPIARY_IMAGE_SUPERVISOR === '1' &&
    !process.env.VESPIARY_SUPERVISED &&
    !process.env.CODER_AGENT_TOKEN &&
    !process.env.CODER_WORKSPACE_NAME &&
    process.argv[2] === 'daemon'
  ) {
    const { supervise } = await import('#updates/container.mjs');
    await supervise();
  } else if (process.argv[2] === 'status-line') {
    process.argv.splice(2, 1);
    await import('../src/providers/claude/status-line-entry.mjs');
  } else {
    const { run } = await import('#cli/index.mjs');
    await run(process.argv, { exit });
  }
} catch (error) {
  console.error(
    `vespiary: ${error instanceof Error ? error.message : String(error)}`
  );
  process.exitCode = 1;
}
