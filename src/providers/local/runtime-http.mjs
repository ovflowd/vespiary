import { unavailable } from '#core/errors.mjs';
import { cutStart } from '#core/text.mjs';
import { scrubText } from '#services/logs/redaction.mjs';

import { RUNTIME_PROBE_TIMEOUT_MS } from './constants.mjs';

/** @import { z } from 'zod' */

const MAX_ERROR_LENGTH = 2000;

/**
 * The end of an error, where a failed command says what went wrong; download
 * progress and tracebacks come before it.
 *
 * @param {unknown} error - What was thrown
 * @returns {string} At most the last `MAX_ERROR_LENGTH` characters
 */
export const errorText = error => {
  const message = scrubText(
    String(/** @type {Error} */ (error)?.message ?? error),
    Infinity
  );

  return cutStart(message, MAX_ERROR_LENGTH);
};

/**
 * GETs and checks a JSON document from a runtime.
 *
 * @template T
 * @param {typeof fetch} fetcher - The fetch implementation
 * @param {string} url - The URL
 * @param {z.ZodType<T>} schema - What the body must look like
 * @returns {Promise<T>} The body
 */
export const getJson = async (fetcher, url, schema) => {
  const response = await fetcher(url, {
    redirect: 'error',
    signal: AbortSignal.timeout(RUNTIME_PROBE_TIMEOUT_MS),
  });

  if (!response.ok) {
    throw unavailable(`${url}: HTTP ${response.status}`);
  }

  const body = await response.json();

  return schema.parse(body);
};
