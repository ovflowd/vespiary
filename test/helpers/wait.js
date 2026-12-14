import { setTimeout as sleep } from "node:timers/promises";

/**
 * Polls `condition` until it holds; the one polling helper for tests that wait on another process or timer.
 * @param {() => unknown} condition  may return a promise
 * @param {{ what?: string, timeoutMs?: number, intervalMs?: number }} [options]
 */
export async function waitUntil(condition, options = {}) {
  const deadline = Date.now() + (options.timeoutMs ?? 15_000);
  for (;;) {
    const done = await condition();
    if (done) return;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${options.what ?? "a condition"}`);
    await sleep(options.intervalMs ?? 10);
  }
}
