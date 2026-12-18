import { execFileAsync, minimalEnv } from '#core/process.mjs';
import { git, gitEnv, gitTry } from '#executor/git.mjs';

import { MAX_BLOB_BYTES, SOURCE_GIT_TIMEOUT_MS } from './constants.mjs';

/** @import { SourceGit, SourceGitOptions } from './types.d.ts' */

/**
 * git for snapshot repositories: an argument array, the daemon's environment
 * without inherited `GIT_*` variables, and a timeout.
 *
 * @param {Record<string, string | undefined>} [env] - The base environment
 * @returns {SourceGit} git bound to that environment
 */
export const createSourceGit = (env = minimalEnv(process.env)) => {
  const bound = gitEnv(env);

  return {
    /**
     * Runs git, throwing on a non-zero exit.
     *
     * @param {string[]} args - git's arguments
     * @param {SourceGitOptions} options - Where, how long and any variables
     * to add
     * @returns {Promise<string>} git's stdout
     */
    run: (args, options) =>
      git(args, {
        cwd: options.cwd,
        env: { ...bound, ...options.env },
        timeoutMs: options.timeoutMs ?? SOURCE_GIT_TIMEOUT_MS,
      }),

    /**
     * Runs git where a failure is an answer.
     *
     * @param {string[]} args - git's arguments
     * @param {SourceGitOptions} options - Where, how long and any variables
     * to add
     * @returns {Promise<string | null>} git's stdout, or null on failure
     */
    probe: (args, options) =>
      gitTry(args, {
        cwd: options.cwd,
        env: { ...bound, ...options.env },
        timeoutMs: options.timeoutMs ?? SOURCE_GIT_TIMEOUT_MS,
      }),

    /**
     * A blob's exact bytes, which `runCommand`'s text output would mangle.
     *
     * @param {string} cwd - The repository
     * @param {string} id - The blob id
     * @returns {Promise<Buffer>} The content
     */
    async blob(cwd, id) {
      const { stdout } = await execFileAsync('git', ['cat-file', 'blob', id], {
        cwd,
        env: bound,
        encoding: 'buffer',
        maxBuffer: MAX_BLOB_BYTES,
        timeout: SOURCE_GIT_TIMEOUT_MS,
      });

      return stdout;
    },
  };
};
