import { z } from 'zod';

import {
  STALE_AFTER_MS,
  TUNNEL_CALL_TIMEOUT_MS,
  TUNNEL_PING_MS,
  TUNNEL_RETRY_MAX_MS,
  TUNNEL_RETRY_MIN_MS,
  TUNNEL_SILENCE_MS,
} from '#cluster/constants.mjs';

/**
 * Whole seconds within bounds, defaulting to one of the tunnel's constants.
 *
 * @param {number} min - The fewest seconds
 * @param {number} max - The most seconds
 * @param {number} defaultMs - The default, in ms
 * @returns {z.ZodDefault<z.ZodNumber>} The field
 */
const seconds = (min, max, defaultMs) =>
  z
    .number()
    .int()
    .min(min)
    .max(max)
    .default(defaultMs / 1000);

// The primary and its members read the ping, call and grace timings, a
// satellite how it notices silence and backs off. Pings stop at 20 s: a
// satellite from before these settings drops a tunnel after 45 s without one.
// The frame sizes and the calls in flight are limits on what a peer may
// send, and stay fixed.
const tunnelSchema = z
  .strictObject({
    pingSec: seconds(5, 20, TUNNEL_PING_MS),
    callTimeoutSec: seconds(5, 300, TUNNEL_CALL_TIMEOUT_MS),
    graceSec: seconds(0, 600, STALE_AFTER_MS),
    silenceSec: seconds(20, 600, TUNNEL_SILENCE_MS),
    retryMinSec: seconds(1, 60, TUNNEL_RETRY_MIN_MS),
    retryMaxSec: seconds(10, 3600, TUNNEL_RETRY_MAX_MS),
  })
  .refine(value => value.retryMaxSec >= value.retryMinSec, {
    message: 'retryMaxSec must be at least retryMinSec',
    path: ['retryMaxSec'],
  })
  .prefault({});

export const clusterSchema = z
  .strictObject({ tunnel: tunnelSchema })
  .prefault({});
