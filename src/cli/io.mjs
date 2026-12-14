/** @import { Io } from './types.d.ts' */

/**
 * The streams, environment and working directory of this process.
 *
 * @returns {Io} The real process I/O
 */
export const processIo = () => ({
  stdin: process.stdin,
  stdout: process.stdout,
  stderr: process.stderr,
  env: process.env,
  cwd: process.cwd(),
});

/**
 * Whether prompts make sense, which needs a terminal at both ends.
 *
 * @param {Io} io - The invocation's I/O
 * @returns {boolean} True when stdin and stdout are terminals (or the I/O says
 * so)
 */
export const isInteractive = io =>
  io.interactive ?? Boolean(io.stdin.isTTY && io.stdout.isTTY);
