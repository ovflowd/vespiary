#!/usr/bin/env node

// Keeps Node's debugger closed, also where the unit starts this file without
// the flag for it.
process.on('SIGUSR1', () => {});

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
  } else if (['gate', 'git-sign', 'sign'].includes(process.argv[2] ?? '')) {
    const { runAgentCommand } = await import('#cli/agent-commands.mjs');
    await runAgentCommand(process.argv, { exit });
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
