import assert from 'node:assert/strict';

/**
 * Batch fast scans and count only CPU time on this thread so scheduling
 * delays on busy runners do not inflate one sample.
 *
 * @param {() => void} run - One synchronous workload
 * @param {number} count - Repetitions
 * @returns {number} CPU microseconds
 */
const measure = (run, count) => {
  const start = process.threadCpuUsage();
  for (let i = 0; i < count; i++) {
    run();
  }
  const { user, system } = process.threadCpuUsage(start);
  return user + system;
};

/**
 * Compare the best sample of each size after warming both. Other programs only
 * add to a sample, through shared caches, so a ratio over the limit is sampled
 * longer before it fails. Keep the limit below the square of the input ratio to
 * catch repeated suffix scans.
 *
 * @param {() => void} small - Baseline workload
 * @param {() => void} large - Same workload on the larger input
 * @param {string} [label] - Identifies the input on failure
 * @param {number} [limit] - Maximum cost ratio
 */
export const assertLinear = (small, large, label = 'scan', limit = 6) => {
  small();
  large();
  let count = 1;
  while (count < 1024 && measure(small, count) < 6_000) {
    count *= 2;
  }
  let [baseline, cost] = [Infinity, Infinity];
  for (let i = 0; i < 7 || (i < 40 && cost / baseline > limit); i++) {
    baseline = Math.min(baseline, measure(small, count));
    cost = Math.min(cost, measure(large, count));
  }
  const ratio = cost / baseline;
  assert.ok(
    ratio <= limit,
    `${label}: larger input cost ${ratio.toFixed(2)}x CPU time`
  );
};
