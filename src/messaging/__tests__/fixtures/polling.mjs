import { HOUR_MS } from '#core/constants.mjs';

/** Keeps background polls out of tests that drive the hub explicitly. */
export const slowPolling = {
  outboxMs: HOUR_MS,
  repliesMs: HOUR_MS,
  briefMs: HOUR_MS,
  batchMs: HOUR_MS,
  superviseMs: HOUR_MS,
};
