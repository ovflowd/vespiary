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
 * Compare paired samples after warming both sizes. A quadratic scan would
 * take about sixteen times as long on the larger input.
 *
 * @param {() => void} small - Baseline workload
 * @param {() => void} large - Same workload with four times as much input
 * @param {string} [label] - Identifies the input on failure
 */
export const assertLinear = (small, large, label = 'scan') => {
  small();
  large();
  let count = 1;
  while (count < 1024 && measure(small, count) < 6_000) {
    count *= 2;
  }
  const ratios = [];
  for (let i = 0; i < 7; i++) {
    const baseline = measure(small, count);
    ratios.push(measure(large, count) / baseline);
  }
  const median = ratios.toSorted((a, b) => a - b)[3];
  assert.ok(
    median <= 6,
    `${label}: 4x input cost ${median.toFixed(2)}x CPU time`
  );
};
