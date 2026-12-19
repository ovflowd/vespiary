import { z } from 'zod';

import { localModelName } from './models.mjs';
import { LOCAL_RUNTIMES } from './runtimes.mjs';

/** @import { DetectResult, LocalModel } from '../types.d.ts' */

const completion = z.object({
  choices: z
    .array(
      z.object({
        message: z.object({
          tool_calls: z
            .array(
              z.object({
                function: z.object({
                  name: z.literal('ping'),
                  arguments: z.string(),
                }),
              })
            )
            .min(1),
        }),
      })
    )
    .min(1),
});

/**
 * Require a structured call. Some servers accept tools but only emit prose.
 * @param {string} url - Server origin
 * @param {string} model - Runtime model name
 * @param {typeof fetch} [fetcher] - HTTP client
 * @returns {Promise<string|null>} Why the model is research-only
 */
export async function probeTools(url, model, fetcher = fetch) {
  try {
    const response = await fetcher(`${url}/v1/chat/completions`, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model,
        max_tokens: 64,
        stream: false,
        messages: [{ role: 'user', content: 'Call ping once now. No text.' }],
        tools: [
          {
            type: 'function',
            function: {
              name: 'ping',
              parameters: { type: 'object', properties: {} },
            },
          },
        ],
      }),
    });
    if (!response.ok) {
      return `tool probe returned HTTP ${response.status}. Check the model and /v1/chat/completions`;
    }
    const body = await response.json();
    const result = completion.safeParse(body);
    if (
      result.success &&
      /^\{\s*\}$/.test(
        result.data.choices[0].message.tool_calls[0].function.arguments.trim()
      )
    ) {
      return null;
    }
    return 'no valid ping tool call. Choose a tool-calling model';
  } catch {
    return 'tool probe failed or timed out. Check the server and refresh';
  }
}

/**
 * Probe the actual launch target, including per-job and per-instance overrides.
 * @param {DetectResult} detected - Cached runtime listing
 * @param {string|null|undefined} model - Model to exercise
 * @param {typeof fetch} [fetcher] - HTTP client
 */
export async function checkLocalTools(detected, model, fetcher = fetch) {
  const local = detected.local;
  if (!local?.running || !model) {
    return;
  }
  const name = localModelName(LOCAL_RUNTIMES[local.runtime], model);
  const entry = local.models.find(item => item.name === name);
  if (entry && entry.toolProblem === undefined) {
    entry.toolProblem = await probeTools(local.url, entry.name, fetcher);
  }
}

/**
 * @param {LocalModel} model - A listed model
 * @returns {string} Tool support or the reason it is restricted
 */
export const toolLabel = model => {
  if (model.toolProblem === undefined) {
    return 'unprobed';
  }
  return model.toolProblem ? `research only — ${model.toolProblem}` : 'tools';
};
