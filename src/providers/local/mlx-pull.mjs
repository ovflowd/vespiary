import { dirname, join } from 'node:path';

import { unavailable } from '#core/errors.mjs';
import { commandFailure } from '#core/process.mjs';

import { PULL_TIMEOUT_MS } from './constants.mjs';
import { LOCAL_RUNTIMES } from './runtimes.mjs';

/** @import { runCommand } from '#core/process.mjs' */
/** @import { ModelPull } from './types.d.ts' */

/**
 * `mlx_lm.generate` beside the configured `mlx_lm.server`.
 *
 * @param {Record<string, any>} settings - `providers.mlx`
 * @returns {string} The command
 */
const mlxGenerate = settings => {
  const server = String(settings.command ?? LOCAL_RUNTIMES.mlx.command);

  return server.includes('/')
    ? join(dirname(server), 'mlx_lm.generate')
    : 'mlx_lm.generate';
};

/**
 * Downloads an MLX model the way `vespiary install runtime mlx` does: mlx-lm
 * has no pull command, so a one-token generation fetches it into the Hugging
 * Face cache.
 *
 * @param {Record<string, any>} settings - `providers.mlx`
 * @param {ModelPull} pull - The pull
 * @param {{ run: typeof runCommand, signal: AbortSignal }} io - How commands
 * run and what stops it
 * @returns {Promise<void>}
 */
export const pullMlx = async (settings, pull, { run, signal }) => {
  pull.status = 'downloading from Hugging Face';

  const result = await run(
    mlxGenerate(settings),
    ['--model', pull.model, '--prompt', 'ok', '--max-tokens', '1'],
    { timeoutMs: PULL_TIMEOUT_MS, signal }
  );

  if (result.code !== 0) {
    throw unavailable(`mlx_lm.generate failed: ${commandFailure(result)}`);
  }

  pull.status = 'success';
};
