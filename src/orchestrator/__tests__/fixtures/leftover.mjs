import { once } from 'node:events';

/** @import { ChildProcess } from 'node:child_process' */

/** Ends by itself, so a failed test leaves nothing behind for long. */
const COMMAND = `
process.on('SIGTERM', () => {});
process.send('ready');
setTimeout(() => process.exit(), 30_000);
`;

/**
 * A provider CLI that starts one command which ignores SIGTERM. Once the
 * command runs, the CLI prints its pid as text, then a session, usage and a
 * final event, all in one write.
 *
 * @param {object} [options] - How the CLI and its command behave
 * @param {'ignore' | 'inherit'} [options.output] - `inherit`: the command
 * holds the CLI's stdout open
 * @param {boolean} [options.detached] - The command leaves the CLI's process
 * group
 * @param {boolean} [options.exits] - The CLI ends its turn without waiting for
 * the command
 * @returns {string} The script
 */
export const cliWithCommand = ({
  output = 'ignore',
  detached = false,
  exits = false,
} = {}) => `
const command = require('node:child_process').spawn(
  process.execPath,
  ['-e', ${JSON.stringify(COMMAND)}],
  { detached: ${detached}, stdio: ['ignore', '${output}', 'ignore', 'ipc'] }
);
command.once('message', () => {
  const usage = { scope: 'total', entries: [{ model: 'fake-1', inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, costUsd: 0.01 }] };
  process.stdout.write([
    { type: 'text', text: String(command.pid) },
    { type: 'session', sessionId: 'sess-1' },
    { type: 'usage', usage },
    { type: 'result' },
  ].map(event => JSON.stringify(event) + '\\n').join(''));
  if (${exits}) process.exit(0);
});
setTimeout(() => process.exit(), 30_000);
`;

/**
 * The pid of the command, once it runs.
 *
 * @param {ChildProcess} cli - A CLI that runs `cliWithCommand`
 * @returns {Promise<number>} The pid
 */
export const commandPid = async cli => {
  const [chunk] = await once(/** @type {any} */ (cli.stdout), 'data');

  return Number(JSON.parse(String(chunk).split('\n', 1)[0]).text);
};
