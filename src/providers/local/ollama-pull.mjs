import { z } from 'zod';

import { unavailable } from '#core/errors.mjs';
import { cutText } from '#core/text.mjs';
import { scrubText } from '#services/logs/redaction.mjs';

/** @import { ModelPull } from './types.d.ts' */

/** The longest status and error a node reports, as the primary checks them. */
const MAX_STATUS_LENGTH = 200;

const pullLine = z.object({
  status: z.string().optional(),
  error: z.string().optional(),
  digest: z.string().optional(),
  total: z.number().nonnegative().optional(),
  completed: z.number().nonnegative().optional(),
});

/**
 * Applies one line of Ollama's pull progress: each layer has its own total,
 * so the pull's is their sum.
 *
 * @param {ModelPull} pull - The pull, updated in place
 * @param {Map<string, { total: number, completed: number }>} layers - The
 * layers so far
 * @param {z.output<typeof pullLine>} line - The line
 * @returns {void}
 */
const applyLine = (pull, layers, line) => {
  if (line.error) {
    throw unavailable(line.error);
  }

  if (line.status) {
    pull.status = cutText(scrubText(line.status), MAX_STATUS_LENGTH);
  }

  if (line.digest && line.total !== undefined) {
    layers.set(line.digest, {
      total: line.total,
      completed: line.completed ?? 0,
    });
  }

  const values = [...layers.values()];

  pull.totalBytes = values.reduce((sum, layer) => sum + layer.total, 0);
  pull.completedBytes = values.reduce((sum, layer) => sum + layer.completed, 0);
};

/**
 * Pulls an Ollama model, following its streamed progress.
 *
 * @param {string} url - Ollama's origin
 * @param {ModelPull} pull - The pull, updated as it goes
 * @param {{ fetcher: typeof fetch, signal: AbortSignal }} io - The fetch
 * implementation and what stops it
 * @returns {Promise<void>}
 */
export const pullOllama = async (url, pull, { fetcher, signal }) => {
  const response = await fetcher(`${url}/api/pull`, {
    redirect: 'error',
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: pull.model, stream: true }),
    signal,
  });

  if (!response.ok || !response.body) {
    const text = await response.text();

    throw unavailable(`Ollama refused the pull: ${text || response.status}`);
  }

  const layers = new Map();
  let rest = '';

  for await (const chunk of response.body.pipeThrough(
    new TextDecoderStream()
  )) {
    const lines = `${rest}${chunk}`.split('\n');

    rest = lines.pop() ?? '';

    for (const text of lines.filter(line => line.trim())) {
      applyLine(pull, layers, pullLine.parse(JSON.parse(text)));
    }
  }

  if (rest.trim()) {
    applyLine(pull, layers, pullLine.parse(JSON.parse(rest)));
  }

  if (pull.status !== 'success') {
    throw unavailable(`the pull ended at "${pull.status}"`);
  }
};
