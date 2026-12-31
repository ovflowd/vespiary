/** What the reading keeps in memory and how long its end takes, whatever a check
 * prints. Too much memory ends the wrapper, and no `catch` helps. */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { it } from 'node:test';
import { pathToFileURL } from 'node:url';

/** @typedef {(text:string)=>void} Print */
/** @typedef {(out:Print,err:Print)=>void} Shape Prints an output bit by bit, so that nothing but the reader keeps it */

const READER = pathToFileURL(`${import.meta.dirname}/../seen-tests.mjs`).href;
/** Megabytes of all that the program keeps, with its modules. */
const HEAP_MAX = 50;

/** @param {Shape} shape - Output of a check that ends with 1
 * @returns {{said:number|null,names:number,endMs:number}} How many failed, how many are named, and the time at the end */
function measure(shape) {
  const { status, stdout, stderr } = spawnSync(
    process.execPath,
    [
      `--max-old-space-size=${HEAP_MAX}`,
      '--input-type=module',
      '-e',
      `import { seenTests } from ${JSON.stringify(READER)};
      const seen = seenTests();
      const print = to => text => {
        const bytes = Buffer.from(text);
        for (let i = 0; i < bytes.length; i += 65536) to(bytes.subarray(i, i + 65536));
      };
      (${shape})(print(seen.output), print(seen.error));
      const start = performance.now();
      const said = seen.end(1, { cwd: '/w', mask: String });
      const endMs = performance.now() - start;
      console.log(JSON.stringify({ said: said?.failed ?? null, names: said?.tests.length ?? 0, endMs }));`,
    ],
    { encoding: 'utf8' }
  );
  assert.equal(status, 0, stderr.slice(-2000));
  return JSON.parse(stdout);
}

it('of Node keeps no long names and no chunks of the output', () => {
  const { said, names, endMs } = measure(out => {
    const long = '漢'.repeat(4000);
    // A chunk of the output for each test, of which only its line is needed.
    const noise = `${'x'.repeat(60_000)}\n`;
    const suites = Array.from({ length: 31 }, (_, n) => '  '.repeat(n));
    const deep = '  '.repeat(31);
    const failed = Array.from(
      { length: 165 },
      (_, n) => `✖ failed test ${n} (${n}.5ms)`
    );
    out('✖ short (1ms)\n');
    for (const indent of suites) {
      out(`${indent}▶ ${long}\n`);
    }
    for (let n = 0; n < 200; n++) {
      out(`${deep}✔ slow test ${n} (40000ms)\n${noise}`);
    }
    for (const line of failed) {
      out(`${deep}${line}\n${noise}`);
    }
    for (const indent of suites.toReversed()) {
      out(`${indent}✖ ${long} (1ms)\n`);
    }
    out(
      'ℹ tests 366\nℹ suites 31\nℹ pass 200\nℹ fail 166\nℹ cancelled 0\nℹ skipped 0\nℹ todo 0\nℹ duration_ms 1\n\n✖ failing tests:\n\n'
    );
    for (const [n, line] of ['✖ short (1ms)', ...failed].entries()) {
      out(
        `test at ${n}/folder/a.mjs:1:1\n${line}\n  Error at /${long}/a.mjs:1\n  ${noise}`
      );
    }
  });
  // It took 171 ms.
  assert.ok(endMs < 50, String(endMs));
  assert.deepEqual([said, names], [166, 1]);
});
