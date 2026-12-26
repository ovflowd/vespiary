import { writeFile } from 'node:fs/promises';

/**
 * Writes a fake Claude CLI that checks for credentials in its configured home.
 *
 * @param {string} command - The fixture executable path
 */
export const writeFakeClaude = async command => {
  await writeFile(
    command,
    [
      '#!/bin/sh',
      'if [ "$1" = "--version" ]; then echo "2.1.99 (Claude Code)"; exit 0; fi',
      'if [ "$1 $2" = "auth status" ]; then test -f "$CLAUDE_CONFIG_DIR/.credentials.json"; exit $?; fi',
      'exit 2',
      '',
    ].join('\n'),
    { mode: 0o755 }
  );
};
