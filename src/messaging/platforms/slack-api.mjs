import { setTimeout as delay } from 'node:timers/promises';

import {
  retryPolicies,
  WebAPIHTTPError,
  WebAPIRateLimitedError,
  WebAPIRequestError,
  WebClient,
} from '@slack/web-api';

import { hasErrorCode } from '#core/errors.mjs';

import { SUBMISSION_TIMEOUT_MS } from '../constants.mjs';
import { sendDirectly } from './base.mjs';

/** @import { FetchResponse } from '@slack/web-api/dist/WebClient.js' */
/** @import { WebClientOptions } from '@slack/web-api' */
/** @import { DirectMessage } from '../types.d.ts' */

export const DISPATCH_REFUSED = 'vespiary_dispatch_refused';
export const DISPATCH_INTERRUPTED = 'vespiary_dispatch_interrupted';

/**
 * Gaps between requests must end when the adapter stops, even when Slack
 * asks the client to wait longer than the daemon's shutdown budget.
 * @param {WebClient} client - Client configured for one attempt per call
 * @param {WebClientOptions} options - Bolt's client settings
 * @param {AbortSignal} signal - Adapter shutdown
 * @returns {WebClient['apiCall']} The request function with retry handling
 */
const retrySlackCall = (client, options, signal) => {
  const {
    retries = 10,
    factor = 2,
    minTimeout = 1000,
    maxTimeout = Infinity,
    randomize = false,
  } = options.retryConfig ?? retryPolicies.tenRetriesInAboutThirtyMinutes;

  return async (method, args) => {
    try {
      for (let attempt = 0; ; attempt += 1) {
        signal.throwIfAborted();
        try {
          return await client.apiCall(method, args);
        } catch (error) {
          const limited = error instanceof WebAPIRateLimitedError;
          const retryable = limited
            ? !options.rejectRateLimitedCalls
            : error instanceof WebAPIHTTPError ||
              error instanceof WebAPIRequestError;
          if (!retryable || attempt >= retries) {
            throw error;
          }
          const jitter = randomize ? 1 + Math.random() : 1;
          const backoff = Math.min(
            maxTimeout,
            jitter * minTimeout * factor ** attempt
          );
          const retryAfter = limited ? error.retryAfter * 1000 : 0;
          await delay(Math.max(backoff, retryAfter), undefined, { signal });
        }
      }
    } catch (error) {
      signal.throwIfAborted();
      throw error;
    }
  };
};

/**
 * Runs Slack requests with abortable retry waits. A submitted message gets
 * time to return its receipt so shutdown can record the completed delivery.
 * @param {WebClientOptions} options - Bolt's client settings
 * @param {string | undefined} token - Bot token
 * @param {AbortSignal} signal - Adapter shutdown
 * @param {DirectMessage['dispatch']} [dispatch] - Authorization for each content attempt
 * @returns {WebClient['apiCall']} The request function for this delivery
 */
export const createSlackCall = (
  options,
  token,
  signal,
  dispatch = sendDirectly
) => {
  const fetch = options.fetch ?? globalThis.fetch;

  // The client's own backoff and Retry-After timers cannot be cancelled.
  const client = new WebClient(token, {
    ...options,
    retryConfig: { retries: 0 },
    rejectRateLimitedCalls: true,
    timeout: Math.min(options.timeout || Infinity, SUBMISSION_TIMEOUT_MS),
    /**
     * Lookups can be abandoned safely before any content is submitted.
     * @param {string | URL} url - Slack API endpoint
     * @param {Parameters<NonNullable<WebClientOptions['fetch']>>[1]} init - SDK request options
     * @returns {Promise<Response | FetchResponse>} The HTTP response, or the bounded lookup response used by the SDK.
     */
    async fetch(url, init) {
      signal.throwIfAborted();
      if (!new URL(url).pathname.endsWith('/chat.postMessage')) {
        const lookupSignal = init?.signal
          ? AbortSignal.any([signal, init.signal])
          : signal;
        return fetch(url, { ...init, signal: lookupSignal });
      }
      try {
        return await dispatch(() => {
          signal.throwIfAborted();
          return fetch(url, init);
        });
      } catch (error) {
        // A platform error passes through the SDK without HTTP error wrapping.
        if (hasErrorCode(error, 'E_FORBIDDEN')) {
          return Response.json({ ok: false, error: DISPATCH_REFUSED });
        }
        if (hasErrorCode(error, 'E_UNAVAILABLE')) {
          return Response.json({ ok: false, error: DISPATCH_INTERRUPTED });
        }
        throw error;
      }
    },
  });

  return retrySlackCall(client, options, signal);
};
