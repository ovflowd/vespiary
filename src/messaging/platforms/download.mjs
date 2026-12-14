import { invalid, unavailable } from '#core/errors.mjs';

import { DOWNLOAD_TIMEOUT_MS, KIB, MIB } from '../constants.mjs';

/** @import { VespiaryError } from '#core/errors.mjs' */

/**
 * A size cap in whole KiB or MiB to one decimal, for chat messages (the CLI
 * shows sizes with `formatBytes` instead).
 *
 * @param {number} bytes - Size
 * @returns {string} The size, rounded
 */
export const formatSizeCap = bytes => {
  if (bytes >= MIB) {
    return `${Math.round((bytes / MIB) * 10) / 10} MiB`;
  }

  return `${Math.max(1, Math.ceil(bytes / KIB))} KiB`;
};

/**
 * The error for a download over the cap.
 *
 * @param {number} maxBytes - The cap
 * @returns {VespiaryError} E_INVALID with reason `too_large`
 */
export const tooLarge = maxBytes =>
  invalid(`larger than ${formatSizeCap(maxBytes)}`, { reason: 'too_large' });

/**
 * Collects a stream into a buffer, aborting as soon as it grows past `maxBytes`
 * (never trust a declared size).
 *
 * @param {AsyncIterable<Uint8Array | string>} stream - The stream
 * @param {number} maxBytes - Size cap
 * @returns {Promise<Buffer>} The content
 */
export const readLimited = async (stream, maxBytes) => {
  /** @type {Buffer[]} */
  const chunks = [];
  let total = 0;

  for await (const chunk of stream) {
    const buffer = Buffer.from(chunk);

    total += buffer.length;

    if (total > maxBytes) {
      /** @type {{ destroy?: () => void }} */ (stream).destroy?.();

      throw tooLarge(maxBytes);
    }

    chunks.push(buffer);
  }

  return Buffer.concat(chunks);
};

/**
 * GETs a URL into a buffer with a size cap and a timeout.
 *
 * @param {string} url - The URL
 * @param
 * {{ maxBytes: number, headers?: Record<string, string>, fetch?: typeof fetch, timeoutMs?: number }}
 * options - Cap, headers, fetch override and timeout
 * @returns {Promise<Buffer>} The content
 */
export const fetchLimited = async (url, options) => {
  const fetchImpl = options.fetch ?? fetch;
  const response = await fetchImpl(url, {
    headers: options.headers,
    redirect: 'follow',
    signal: AbortSignal.timeout(options.timeoutMs ?? DOWNLOAD_TIMEOUT_MS),
  });

  if (!response.ok) {
    throw unavailable(`download failed with HTTP ${response.status}`);
  }

  const declared = Number(response.headers.get('content-length') ?? '0');

  if (declared > options.maxBytes) {
    await response.body?.cancel();

    throw tooLarge(options.maxBytes);
  }

  if (!response.body) {
    return Buffer.alloc(0);
  }

  return readLimited(response.body, options.maxBytes);
};
