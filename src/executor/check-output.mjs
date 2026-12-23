import { createHash } from 'node:crypto';

const TAIL_LIMIT = 128 * 1024;
/** Node's spec reporter repeats failures at the end, after variable timings.
 * @param {string} tail - Bounded end of stdout
 * @returns {string[]|null} Sorted test locations and titles if complete */
export function failedTests(tail) {
  const [summary, failures, ...extra] = tail.split('✖ failing tests:');
  if (!failures || extra.length) {
    return null;
  }
  const count = Number(/^ℹ fail (\d+)$/m.exec(summary)?.[1]);
  const ids = Array.from(
    failures.matchAll(/^test at (.+)\n✖ (.+?) \([\d.]+ms\)$/gm),
    match => JSON.stringify([match[1], match[2]])
  );
  return count && count === ids.length ? ids.toSorted() : null;
}
/** Separate streams make fingerprints independent of pipe scheduling. */
export function checkOutput() {
  const stdout = createHash('sha256');
  const stderr = createHash('sha256');
  let tail = '';
  let errors = '';
  return {
    /** @param {Buffer} chunk - Standard output */
    output(chunk) {
      stdout.update(chunk);
      tail = (tail + chunk.toString()).slice(-TAIL_LIMIT);
    },
    /** @param {Buffer} chunk - Diagnostic output */
    error(chunk) {
      stderr.update(chunk);
      errors = (errors + chunk.toString()).slice(-TAIL_LIMIT);
    },
    /** What standard output and standard error ended with. */
    ends: () => [tail, errors],
    /** @param {number} code - Check exit code */
    result(code) {
      if (code === 0) {
        return 'ok';
      }
      const tests = failedTests(tail);
      const evidence = tests ? JSON.stringify(tests) : stdout.digest('hex');
      const hash = stderr.update(evidence).digest('hex');
      return `${code}-${hash}`;
    },
  };
}
