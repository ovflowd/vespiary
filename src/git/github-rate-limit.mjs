/**
 * Recognizes GitHub throttling when the error has no retry headers.
 *
 * @param {{ message?: unknown } | null} body - Parsed GitHub error
 * @returns {boolean} Whether the message reports a rate limit
 */
export const hasRateLimitMessage = body =>
  typeof body?.message === 'string' &&
  /rate[- ]limit|abuse detection/i.test(body.message);

/** Retain only classification flags from a GitHub refusal.
 * @param {{message?:unknown}|null} body - Parsed error
 * @returns {{ rateLimitMessage: boolean; denied: boolean; }}
 * Rate-limit and access-denial signals without retaining the response body.
 */
export function refusal(body) {
  return {
    rateLimitMessage: hasRateLimitMessage(body),
    denied:
      typeof body?.message === 'string' &&
      /resource not accessible by (?:integration|personal access token)|insufficient permissions|requires .+ scope/i.test(
        body.message
      ),
  };
}
