import { VespiaryError } from "../../core/errors.js";

const DOWNLOAD_TIMEOUT_MS = 120_000;

/** @param {number} maxBytes */
export const tooLarge = (maxBytes) =>
  new VespiaryError("E_INVALID", `larger than ${formatBytes(maxBytes)}`, { details: { reason: "too_large" } });

/** @param {number} bytes */
export function formatBytes(bytes) {
  if (bytes >= 1024 * 1024) return `${Math.round((bytes / (1024 * 1024)) * 10) / 10} MiB`;
  return `${Math.max(1, Math.ceil(bytes / 1024))} KiB`;
}

/**
 * Collects a stream into a buffer, aborting as soon as it grows past `maxBytes` (never trust a declared size).
 * @param {AsyncIterable<Uint8Array | string>} stream
 * @param {number} maxBytes
 * @returns {Promise<Buffer>}
 */
export async function readLimited(stream, maxBytes) {
  /** @type {Buffer[]} */
  const chunks = [];
  let total = 0;
  for await (const chunk of stream) {
    const buffer = typeof chunk === "string" ? Buffer.from(chunk) : Buffer.from(chunk);
    total += buffer.length;
    if (total > maxBytes) {
      const destroyable = /** @type {{ destroy?: () => void }} */ (/** @type {unknown} */ (stream));
      destroyable.destroy?.();
      throw tooLarge(maxBytes);
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

/**
 * GET a URL into a buffer with a size cap and a timeout.
 * @param {string} url
 * @param {{ maxBytes: number, headers?: Record<string, string>, fetch?: typeof fetch, timeoutMs?: number }} options
 * @returns {Promise<Buffer>}
 */
export async function fetchLimited(url, options) {
  const fetchImpl = options.fetch ?? fetch;
  const response = await fetchImpl(url, {
    headers: options.headers,
    redirect: "follow",
    signal: AbortSignal.timeout(options.timeoutMs ?? DOWNLOAD_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new VespiaryError("E_UNAVAILABLE", `download failed with HTTP ${response.status}`);
  }
  const declared = Number(response.headers.get("content-length") ?? "0");
  if (declared > options.maxBytes) {
    await response.body?.cancel();
    throw tooLarge(options.maxBytes);
  }
  if (!response.body) return Buffer.alloc(0);
  return readLimited(
    /** @type {AsyncIterable<Uint8Array>} */ (/** @type {unknown} */ (response.body)),
    options.maxBytes,
  );
}
