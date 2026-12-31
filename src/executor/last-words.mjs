/**
 * Without a status the daemon only knows that a wrapper is gone. What ended it
 * goes to the job's stderr log, whose end the job's error quotes.
 */
import { appendFile } from 'node:fs/promises';

import { KeyMask } from '#core/key-mask.mjs';
import { createPaths } from '#core/paths.mjs';
import { environmentKeys } from '#providers/job-keys.mjs';

/** @typedef {{ jobId: string, home: string, env?: NodeJS.ProcessEnv }} Job */

/**
 * @param {Job} job - The job, Vespiary's home and the job's environment
 * @param {unknown} error - What ended the wrapper
 * @returns {Promise<void>}
 */
const write = async ({ jobId, home, env }, error) => {
  const { name, message } = /** @type {Error} */ (error);
  // Both can quote what they read.
  const said = ['SyntaxError', 'ZodError'].includes(name)
    ? `${name} in what the job was given`
    : String(message).split('\n')[0];
  const mask = new KeyMask(environmentKeys(env ?? process.env));
  const { line } = mask.maskRecord({ line: `vespiary: ${said}` });
  const { stderr } = createPaths(home).job(jobId);
  // Where the folder takes no writes, the daemon's own check says why.
  await appendFile(stderr, `${line}\n`, { mode: 0o660 }).catch(() => {});
};

/**
 * @template {Job} T
 * @param {(options: T) => Promise<number>} run - A wrapper
 * @returns {(options: T) => Promise<number>} The same, which leaves its last
 * line behind when it throws
 */
export const withLastWords = run => async options => {
  try {
    const code = await run(options);

    return code;
  } catch (error) {
    await write(options, error);
    throw error;
  }
};
