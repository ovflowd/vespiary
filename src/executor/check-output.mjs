import { createHash } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';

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
/**
 * Separate streams make fingerprints independent of pipe scheduling.
 * @returns {{ output(chunk: Buffer): void; error(chunk: Buffer): void; ends: () => string[]; result(code: number): string; }}
 * Stream handlers with bounded diagnostics and a stable failure fingerprint.
 */
export function checkOutput() {
  const stdout = createHash('sha256');
  const stderr = createHash('sha256');
  const outputText = new StringDecoder('utf8');
  const errorText = new StringDecoder('utf8');
  let tail = '';
  let errors = '';
  /**
   * Flushes both decoders and returns the bounded output tails.
   * @returns {string[]}
   * The standard-output tail first, followed by the standard-error tail.
   */
  const ends = () => {
    tail = (tail + outputText.end()).slice(-TAIL_LIMIT);
    errors = (errors + errorText.end()).slice(-TAIL_LIMIT);
    return [tail, errors];
  };
  return {
    /** @param {Buffer} chunk - Standard output */
    output(chunk) {
      stdout.update(chunk);
      tail = (tail + outputText.write(chunk)).slice(-TAIL_LIMIT);
    },
    /** @param {Buffer} chunk - Diagnostic output */
    error(chunk) {
      stderr.update(chunk);
      errors = (errors + errorText.write(chunk)).slice(-TAIL_LIMIT);
    },
    /** What standard output and standard error ended with. */
    ends,
    /**
     * @param {number} code - Check exit code
     * @returns {string}
     * An exit-code and output fingerprint that can be compared with the baseline.
     */
    result(code) {
      if (code === 0) {
        return 'ok';
      }
      ends();
      const tests = failedTests(tail);
      const evidence = tests ? JSON.stringify(tests) : stdout.digest('hex');
      const hash = stderr.update(evidence).digest('hex');
      return `${code}-${hash}`;
    },
  };
}
