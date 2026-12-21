/**
 * Recognizes GitHub throttling when the error has no retry headers.
 *
 * @param {{ message?: unknown } | null} body - Parsed GitHub error
 * @returns {boolean} Whether the message reports a rate limit
 */
export const hasRateLimitMessage = body =>
  typeof body?.message === 'string' && /rate limit/i.test(body.message);
