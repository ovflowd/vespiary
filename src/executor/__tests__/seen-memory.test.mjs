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
 * @param {string} [source] - Its text, if that is another one
 * @returns {{said:number|null,names:number,endMs:number}} How many failed, how many are named, and the time at the end */
function measure(shape, source = String(shape)) {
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
      (${source})(print(seen.output), print(seen.error));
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

it('of Vitest keeps no suites without an end', () => {
  // It took more than 1.8 GB, which ended the program.
  const { said } = measure((out, err) => {
    const fails = Array.from({ length: 200 }, (_, n) => ` FAIL  a.js > x${n}`);
    err(`⎯⎯ Failed Tests 200 ⎯⎯\n${fails.join('\n')}\n`);
    out(' RUN  v5.1.2 /w\n\n ❯ a.js (200 tests | 200 failed) 90000ms\n');
    for (let n = 0; n < 1000; n++) {
      out(`${' '.repeat(3 + 2 * n)}❯ ${'a'.repeat(3500 - 2 * n)} (200)\n`);
    }
    for (let n = 0; n < 200; n++) {
      out(`${' '.repeat(2003)}× t${n} 40000ms\n`);
    }
    out(
      '\n Test Files  1 failed (1)\n      Tests  200 failed (200)\n   Duration  1s\n'
    );
  });
  assert.equal(said, null);
});

/** @type {Shape} */
const belowLongSuites = out => {
  out(' RUN  v5.1.2 /w\n\n ❯ a.js (201 tests | 1 failed) 90000ms\n');
  for (let n = 0; n < 31; n++) {
    out(`${' '.repeat(3 + 2 * n)}❯ ${'漢'.repeat(4000)} (201)\n`);
  }
  for (let n = 0; n < 200; n++) {
    out(`${' '.repeat(65)}MARK t${n} 40000ms\n`);
  }
};

for (const mark of ['×', '✓']) {
  it(`of Vitest joins no long names of suites (${mark})`, () => {
    const { said } = measure(
      belowLongSuites,
      String(belowLongSuites).replace('MARK', mark)
    );
    assert.equal(said, null);
  });
}

it('of Vitest keeps no chunks of the output', () => {
  const { said, names, endMs } = measure((out, err) => {
    const noise = `漢${'x'.repeat(60_000)}\n`;
    err('⎯⎯ Failed Tests 200 ⎯⎯\n');
    for (let n = 0; n < 200; n++) {
      err(` FAIL  number/${n}.test.js > failed test number ${n}\n${noise}`);
    }
    out(' RUN  v5.1.2 /w\n\n');
    for (let n = 0; n < 200; n++) {
      out(
        ` ❯ folder/of/${n}.js (1 test) 90000ms\n   ✓ suite number ${n} (1)\n     ✓ slow test number ${n} 40000ms\nstderr | folder/of/${n}.js > x\n${noise}`
      );
    }
    for (let n = 0; n < 200; n++) {
      out(
        ` ❯ number/${n}.test.js (1 test | 1 failed) 90000ms\n   × failed test number ${n} 5ms\n${noise}`
      );
    }
    out(
      '\n Test Files  200 failed | 200 passed (400)\n      Tests  200 failed | 200 passed (400)\n   Duration  1s\n'
    );
  });
  assert.deepEqual([said, names], [200, 25]);
  assert.ok(endMs < 50, String(endMs));
});

it('of Playwright keeps no chunks of the output', () => {
  const { said, names, endMs } = measure(out => {
    const noise = `漢${'x'.repeat(60_000)}\n`;
    out('Running 600 tests using 1 worker\n\n');
    for (let n = 0; n < 200; n++) {
      out(
        `  ✓  ${2 * n + 1} a.js:${n}:1 › slow test number ${n} (40.0s)\n  ✘  ${2 * n + 2} a.js:${n}:2 › failed test number ${n} (1ms)\n${noise}`
      );
    }
    for (let n = 0; n < 200; n++) {
      out(`  ✘  ${n + 401} a.js:${n}:3 › flaky test number ${n} (1ms)\n`);
    }
    for (const [kind, column] of [
      ['failed', 2],
      ['flaky', 3],
    ]) {
      out(`  200 ${kind}\n`);
      for (let n = 0; n < 200; n++) {
        out(`    a.js:${n}:${column} › ${kind} test number ${n} ───\n`);
      }
    }
    out('  200 passed (1.0h)\n');
  });
  assert.deepEqual([said, names], [200, 25]);
  assert.ok(endMs < 50, String(endMs));
});

it('of Playwright keeps little for each of many tests', () => {
  const { said } = measure(out => {
    out('Running 400000 tests using 1 worker\n\n');
    for (let n = 0; n < 400_000; n += 1000) {
      const lines = Array.from(
        { length: 1000 },
        (_, k) => `  ✓  ${(n + k) * 7919 * 32} a.js:1:1 › x (1ms)`
      );
      out(`${lines.join('\n')}\n`);
    }
  });
  assert.equal(said, null);
});
