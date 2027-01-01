/** What Vitest and Playwright print, as it was recorded, and what it takes to say
 * nothing about it. What all runners share is in seen-tests.test.mjs. */

import assert from 'node:assert/strict';
import { hash } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { after, describe, it } from 'node:test';
import { stripVTControlCharacters } from 'node:util';

import { seenSchema } from '../check-evidence.mjs';
import { seenTests } from '../seen-tests.mjs';

/** @typedef {{out:string,err:string}} Output */
/** @typedef {ReturnType<ReturnType<typeof seenTests>['end']>} Said */

const FOLDER = join(import.meta.dirname, '../../__tests__/fixtures/seen');
/** A checkout with the files that the output names. */
const SHOP = mkdtempSync(join(tmpdir(), 'vsp-shop-'));
after(() => rmSync(SHOP, { recursive: true }));
for (const file of [
  'a.test.js',
  'green/cart.test.mjs',
  'red/cart.test.mjs',
  'red/mail.test.mjs',
  'red/cart.spec.mjs',
  'red/mail.spec.mjs',
]) {
  mkdirSync(dirname(join(SHOP, file)), { recursive: true });
  writeFileSync(join(SHOP, file), '');
}

/** @param {string} name - Of the file
 * @returns {string} What a runner printed, with only the folder changed */
const text = name =>
  readFileSync(join(FOLDER, `${name}.txt`), 'utf8').replaceAll(
    '/work/shop',
    SHOP
  );
/** @param {string} name - Version and tests
 * @returns {Output} Both streams of Vitest */
const vitest = name => ({
  out: text(`vitest-${name}`),
  err: name.endsWith('green') ? '' : text(`vitest-${name}-errors`),
});
/** @param {string} name - Tests
 * @returns {Output} What Playwright printed, which is all on one stream */
const playwright = name => ({ out: text(`playwright-1.66-${name}`), err: '' });

/** @param {Output} output - Of a check
 * @param {number|null} [code] - Exit code
 * @param {{size?:number,last?:boolean}} [how] - Bytes of a chunk, and whether stderr comes last
 * @returns {Said} */
function read({ out, err }, code = 1, { size = 65_536, last = false } = {}) {
  const seen = seenTests();
  /** @param {(chunk:Buffer)=>void} to - Stream
   * @param {string} all - What it prints */
  const print = (to, all) => {
    const bytes = Buffer.from(all);
    for (let start = 0; start < bytes.length; start += size) {
      to(bytes.subarray(start, start + size));
    }
  };
  if (!last) {
    print(seen.error, err);
  }
  print(seen.output, out);
  if (last) {
    print(seen.error, err);
  }
  return seen.end(code, { cwd: SHOP, mask: String });
}
/** @param {Said} said
 * @returns {(string|number|undefined)[][]|undefined} What people see of it */
const named = said =>
  said?.tests
    .map(({ file, name, result }) => [result, file, name])
    .toSorted((a, b) => a.join(' ').localeCompare(b.join(' ')));
/** @param {Said} said
 * @returns {unknown[]} Its numbers */
const sums = said => [said?.format, said?.ran, said?.failed, said?.flaky];

/** @param {string} all - Output
 * @param {string|RegExp} part - What to change
 * @param {string} by - What stands there then
 * @returns {string} The output, which differs */
function swap(all, part, by) {
  const other = all.replace(part, () => by);
  assert.notEqual(other, all, String(part));
  return other;
}

/** Every line that counts, left out, twice, and with other numbers.
 * @param {string} all - Output
 * @param {RegExp} counts - What such a line looks like
 * @param {(all:string)=>Said} say - Reads it
 * @param {RegExp} [free] - Lines that may be missing or doubled */
function assertExact(all, counts, say, free = /^$/) {
  const rows = all.split('\n');
  let tried = 0;
  for (const [n, row] of rows.entries()) {
    if (!counts.test(row)) {
      continue;
    }
    tried++;
    if (!free.test(row)) {
      const without = rows.toSpliced(n, 1).join('\n');
      assert.equal(say(without), undefined, `without ${row}`);
      const twice = rows.toSpliced(n, 0, row).join('\n');
      assert.equal(say(twice), undefined, `twice ${row}`);
    }
    for (const { index, 0: digits } of row.matchAll(
      /(?<![#x\d])\d+(?= (?:tests?|failed|passed|skipped|todo|did|flaky)\b|\)$)/g
    )) {
      const more = `${row.slice(0, index)}${Number(digits) + 1}${row.slice(index + digits.length)}`;
      assert.equal(say(rows.with(n, more).join('\n')), undefined, more);
    }
  }
  assert.ok(tried > 5);
}

/** A run whose files have slow tests.
 * @param {string[]} rows - Of the tests, below their file
 * @param {{ms?:number,after?:string}} [more] - Time of the file, and what is printed after it
 * @returns {Output} */
const slow = (rows, { ms = 200_000, after: end = '' } = {}) => ({
  out: [
    ` RUN  v5.1.2 ${SHOP}`,
    '',
    ` ✓ a.test.js (9 tests) ${ms}ms`,
    ...rows,
    end,
    ' Test Files  1 passed (1)',
    '      Tests  9 passed (9)',
    '   Start at  05:00:00',
    '   Duration  200.0s',
    '',
  ].join('\n'),
  err: '',
});
/** @param {Output} output
 * @returns {string[]|undefined} */
const slowNames = output => read(output, 0)?.tests.map(test => test.name);

/** @param {string[]} fails - Lines of the list
 * @param {string[]} rows - Lines of the tree
 * @returns {(string|number|undefined)[][]|undefined} */
const listOf = (fails, rows) => {
  const { length } = rows;
  const out = [
    ` RUN  v4.1.12 ${SHOP}`,
    ` ❯ a.test.js (${length} tests | ${length} failed) 90000ms`,
    ...rows,
    '',
    ' Test Files  1 failed (1)',
    `      Tests  ${length} failed (${length})`,
    '   Duration  1.0s',
  ].join('\n');
  const err = [`⎯⎯ Failed Tests ${length} ⎯⎯`, ...fails, ''].join('\n');
  return read({ out, err })
    ?.tests.map(({ name, durationMs }) => [name, durationMs])
    .toSorted();
};
/** @param {string[]} rows - Names of the failed tests
 * @param {number} [count] - How many there are
 * @returns {string} The end of a run without times */
const failing = (rows, count = rows.length) =>
  [
    `Running ${count} tests using 1 worker`,
    `  ${count} failed`,
    ...rows.map(row => `    ${row} ───`),
  ].join('\n');

/** @type {(rows:string[],count?:number)=>Said} */
const sayFailing = (rows, count) =>
  read({ out: failing(rows, count), err: '' });
/** @param {string[]} rows
 * @returns {Said} */
const sayPassing = rows =>
  read(
    {
      out: `Running ${rows.length} tests using 1 worker\n${rows.join('\n')}\n  ${rows.length} passed (1.0h)\n`,
      err: '',
    },
    0
  );
/** @param {number} depth - Of a slow test below suites
 * @returns {string[]|undefined} */
const nested = depth => {
  const rows = Array.from(
    { length: depth },
    (_, n) => `${'  '.repeat(n)}   ✓ s (9)`
  );
  return slowNames(slow([...rows, `${'  '.repeat(depth)}   ✓ a 40000ms`]));
};
describe('Vitest', () => {
  const red = [
    ['failed', 'red/cart.test.mjs', 'cart > totals > never works'],
    ['failed', 'red/cart.test.mjs', 'cart > totals > shows the discount'],
    ['failed', 'red/cart.test.mjs', 'sends'],
    ['failed', 'red/mail.test.mjs', 'sends'],
  ];
  for (const version of ['5', '4']) {
    it(`reads the output of version ${version}`, () => {
      const said = read(vitest(`${version}-red`));
      // Two tests of one file have the same name, so nobody can name them.
      assert.deepEqual(sums(said), ['vitest', 9, 6, 0]);
      assert.deepEqual(named(said), red);
      assert.deepEqual(seenSchema.parse(said), said);
      assert.deepEqual(read(vitest(`${version}-colors`)), said);
      for (const how of [{ size: 1 }, { size: 7 }, { last: true }]) {
        assert.deepEqual(read(vitest(`${version}-red`), 1, how), said);
      }
      for (const code of [0, 2, null]) {
        assert.equal(read(vitest(`${version}-red`), code), undefined);
      }
      assert.equal(read(vitest(`${version}-green`), 1), undefined);
    });
  }

  it('names a slow test, and a suite only if it holds the whole file', () => {
    const said = read(vitest('5-green'), 0);
    assert.deepEqual(sums(said), ['vitest', 6, 0, 0]);
    assert.deepEqual(named(said), [
      ['passed', 'green/cart.test.mjs', '… > waits for the bank'],
    ]);
    assert.equal(said?.tests[0].durationMs, 31_001);
    // Version 4 prints none of them.
    const { out, err } = vitest('4-green');
    assert.deepEqual(read({ out, err }, 0), said);
    const top = swap(out, 'warms up  402ms', 'warms up  30402ms');
    assert.deepEqual(named(read({ out: top, err }, 0)), [
      ['passed', 'green/cart.test.mjs', '… > waits for the bank'],
      ['passed', 'green/cart.test.mjs', 'warms up'],
    ]);
    const [, test] = read({ out: top, err }, 0)?.tests ?? [];
    const id = ['vitest', 'green/cart.test.mjs', 'warms up'];
    assert.equal(test.id, hash('sha256', JSON.stringify(id)));
  });

  it('names the project and the file as Vitest does if there are projects', () => {
    const said = read(vitest('5-projects'));
    assert.deepEqual(sums(said), ['vitest', 6, 6, 0]);
    // The file is seen from the folder of its project, which nobody prints.
    assert.deepEqual(named(said), [
      ['failed', '', '[one] red/mail.test.mjs > sends'],
      ['failed', '', '[two] red/mail.test.mjs > sends'],
    ]);
    const { out, err } = vitest('5-projects');
    const plain = stripVTControlCharacters(err);
    assert.deepEqual(read({ out, err: plain }), said);
    // Each project has a test that failed only in the other one.
    const crossed = {
      out: swap(stripVTControlCharacters(out), '× sends', '× late'),
      err: plain.replace(/ > sends(?![^]* > sends)/, ' > late'),
    };
    assert.equal(read(crossed), undefined);
  });

  it('says nothing where something else went wrong, or was stopped', () => {
    for (const name of ['load', 'hook', 'late', 'bail']) {
      assert.equal(read(vitest(`5-${name}`)), undefined, name);
    }
    const { out, err } = vitest('5-red');
    for (const line of [
      '⎯⎯⎯⎯⎯⎯ Failed Suites 1 ⎯⎯⎯⎯⎯⎯⎯',
      '⎯⎯⎯⎯⎯⎯ Unhandled Errors ⎯⎯⎯⎯⎯⎯',
      'ERROR: Coverage for lines (50%) does not meet global threshold (90%)',
    ]) {
      assert.equal(read({ out, err: `${err}${line}\n` }), undefined, line);
    }
    const errors = '     Errors  1 error\n   Start at';
    const more = swap(out, '   Start at', errors);
    assert.equal(read({ out: more, err }), undefined);
    const types = 'Type Errors  1 failed\n   Start at';
    const typed = swap(out, '   Start at', types);
    assert.equal(read({ out: typed, err }), undefined);
    const none = swap(typed, 'Type Errors  1 failed', 'Type Errors  no errors');
    assert.ok(read({ out: none, err }));
  });

  it('says nothing if any number, name or line differs', () => {
    for (const version of ['5', '4']) {
      const { out, err } = vitest(`${version}-red`);
      assertExact(
        out,
        /^ {1,11}(?:[✓❯×↓] (?!.* \(\d+\)$)|RUN |Test|Start|Duration)/,
        other => read({ out: other, err }),
        /^ +Start/
      );
      // A test has a line for each of its errors, so one can stand there twice.
      const lines = new Set(err.match(/^(?: FAIL |⎯+ Failed).*$/gm));
      assert.equal(lines.size, 6);
      for (const line of lines) {
        const gone = err.replaceAll(`${line}\n`, '');
        assert.equal(read({ out, err: gone }), undefined, `without ${line}`);
        const other = err.replaceAll(line, swap(line, / (?=\S+$)/, ' not '));
        assert.equal(read({ out, err: other }), undefined, `not ${line}`);
      }
      const count = swap(err, 'Failed Tests 6', 'Failed Tests 5');
      assert.equal(read({ out, err: count }), undefined);
      const elsewhere = swap(out, '× sends ', '× sent ');
      assert.equal(read({ out: elsewhere, err }), undefined);
    }
  });

  it('says nothing if the totals agree with each other, but not with the tests', () => {
    const { out, err } = vitest('5-red');
    for (const [part, by] of [
      ['2 failed (2)', '2 failed | 1 passed (3)'],
      ['2 failed (2)', '1 failed | 1 passed (2)'],
      [
        '2 passed | 1 expected fail | 1 skipped (10)',
        '3 passed | 1 expected fail | 1 skipped (11)',
      ],
      ['1 expected fail | 1 skipped (10)', '2 expected fail (10)'],
      ['× twice', '✓ twice'],
      ['   Start at', '    Leaks  1 leak\n   Start at'],
    ]) {
      assert.equal(read({ out: swap(out, part, by), err }), undefined, by);
    }
    const [, files, tests] = /\n( Test Files.*\n)( +Tests.*\n)/.exec(out) ?? [];
    const turned = swap(out, files + tests, tests + files);
    assert.equal(read({ out: turned, err }), undefined);
    const cut = out.slice(0, out.indexOf('\n   Duration'));
    assert.equal(read({ out: cut, err }), undefined);
    const banner = '⎯⎯⎯⎯⎯⎯ Source Errors ⎯⎯⎯⎯⎯⎯⎯';
    const source = swap(out, '\n Test Files', `${banner}\n Test Files`);
    assert.equal(read({ out: source, err }), undefined);
  });

  it('says nothing if a line that counts is too long or broken', () => {
    const { out, err } = vitest('5-red');
    const long = 'x'.repeat(5000);
    for (const [first, second] of [
      [long, long],
      ['sen\uFFFDds', 'sen\uFFFDds'],
    ]) {
      const other = {
        out: out.replaceAll('sends', first),
        err: err.replaceAll('sends', second),
      };
      assert.equal(read(other), undefined);
      assert.equal(read({ out, err: other.err }), undefined);
    }
    const said = `stdout | a.test.js\n${long}\uFFFD\n\n Test Files`;
    assert.ok(read({ out: swap(out, ' Test Files', said), err }));
  });

  it('believes neither stream alone', () => {
    const { out, err } = vitest('5-red');
    assert.equal(read({ out, err: '' }), undefined);
    assert.equal(read({ out: `${err}${out}`, err: '' }), undefined, '2>&1');
    assert.equal(read({ out, err: err + err }), undefined);
    assert.equal(read({ out: out + out, err }), undefined);
    const green = vitest('5-green');
    // A run beside it, with one stream here and one there.
    assert.equal(read({ out: green.out, err }, 0), undefined);
    assert.equal(read({ out: green.out, err }), undefined);
    assert.equal(read({ out, err: err + green.out }), undefined);
    assert.equal(read({ out: green.out, err: green.out }, 0), undefined);
    assert.equal(read({ out: err + green.out, err: '' }, 0), undefined);
    for (const line of [
      '      Tests  1 passed (1)',
      ' Test Files  1 passed (1)',
      ' RUN  v5.1.2 /elsewhere',
      ' ✓ other.test.js (1 test) 3ms',
      '⎯⎯⎯ Failed Tests 1 ⎯⎯⎯',
    ]) {
      const other = swap(green.out, '\n\n ✓', `\n\n${line}\n ✓`);
      assert.equal(read({ out: other, err: '' }, 0), undefined, line);
    }
    // An error that quotes the line of a test which did not fail.
    const quoted = swap(err, 'Error: always', 'Error:\n FAIL  a.test.js > x\n');
    assert.equal(read({ out, err: quoted }), undefined);
    // Before the list, it is only what a test printed.
    assert.ok(read({ out, err: ` FAIL  a.test.js > x\n${err}` }));
  });

  it('lets only Vitest itself speak after its totals', () => {
    const { out } = vitest('5-green');
    for (const line of [
      '    Isolate  31 workers spawned · ~56ms startup each (spawn + environment, per file)\n             at least ~813ms faster with isolate: false — reuses workers across files instead of one per file',
      'JUNIT report written to /tmp/x.xml',
    ]) {
      assert.ok(read({ out: `${out}${line}\n\n`, err: '' }, 0), line);
    }
    for (const line of [
      'All fine',
      'File      | % Stmts |',
      ' % Coverage report from v8\nAll fine',
      ' % Coverage report from v8\n ✓ a.test.js (1 test) 3ms',
      ' % Coverage report from v8\n Test Files  1 passed (1)',
      ' % Coverage report from v8\n % Coverage report from v8\n::error::x',
      '::error file=a.test.js::x',
      ' ✓ a.test.js (1 test) 3ms',
    ]) {
      assert.equal(read({ out: `${out}${line}\n`, err: '' }, 0), undefined);
    }
  });

  it('reads on past its own report of the coverage', () => {
    const own = { out: text('vitest-5-coverage'), err: '' };
    const green = read(own, 0);
    assert.deepEqual(slowNames(own), ['cart > waits for the bank']);
    assert.deepEqual(sums(green), ['vitest', 2, 0, 0]);
    for (const name of ['colors', 'summary']) {
      const out = text(`vitest-5-coverage-${name}`);
      assert.ok(read({ out, err: '' }, 0), name);
    }
    const coveredRed = {
      out: text('vitest-5-coverage-red'),
      err: text('vitest-5-coverage-red-errors'),
    };
    assert.deepEqual(sums(read(coveredRed)), ['vitest', 2, 1, 0]);
    // A second run in the same check.
    const twice = text('vitest-5-coverage') + vitest('5-green').out;
    assert.equal(read({ out: twice, err: '' }, 0), undefined);
    const missed = {
      out: text('vitest-5-coverage-missed'),
      err: text('vitest-5-coverage-missed-errors'),
    };
    assert.equal(read(missed), undefined);
  });

  it('names no slow test if its name can go on, or if the file was faster', () => {
    assert.deepEqual(
      slowNames(
        slow(['   ✓ a 40000ms', '   ✓ b (retry x1) 50000ms (retry x2)'])
      ),
      ['b (retry x1)', 'a']
    );
    assert.deepEqual(slowNames(slow(['   ✓ a 40000ms', ' b 300ms'])), []);
    assert.deepEqual(
      slowNames(slow(['   ✓ a 40000ms'], { after: '\n b 300ms' })),
      []
    );
    assert.deepEqual(
      slowNames(slow(['   ✓ a 40000ms'], { after: 'stdout | a.test.js\nx\n' })),
      ['a']
    );
    assert.equal(
      slowNames(slow(['   ✓ a 40000ms', 'b 300ms'], { ms: 310 })),
      undefined
    );
    // A test wrote the first part of the line of the file.
    const { out, err } = slow(['   ✓ a 40000ms']);
    const glued = swap(out, ' ✓ a.test.js', ' ✓ b.js (1 test) 3ms ✓ a.test.js');
    assert.equal(slowNames({ out: glued, err }), undefined);
    // Another one is what it printed before that.
    for (const before of [' ✓', ' ✓ ', ' ❯ half a na', ' ✓ b', '  ', 'dots']) {
      const other = swap(out, ' ✓ a.test.js', `${before} ✓ a.test.js`);
      assert.equal(slowNames({ out: other, err }), undefined, before);
    }
    const rows = ['   ✓ ready   ✓ a 40000ms', '   ✓ half a na   × b 41000ms'];
    assert.deepEqual(slowNames(slow([...rows, '   ✓ c 42000ms'])), ['c']);
    assert.deepEqual(
      slowNames(slow(['   ✓ ready   ✓ cart (9)', '     ✓ a 40000ms'])),
      []
    );
    // Only the tests below their file are its tests.
    assert.deepEqual(slowNames(slow(['', '   ✓ a 40000ms'])), []);
    // The same name twice.
    assert.deepEqual(slowNames(slow(['   ✓ a 40000ms', '   ✓ a 41000ms'])), []);
    assert.equal(
      slowNames(slow(['     ✓ inner (1)', '     ✓ a 40000ms'])),
      undefined
    );
    const day = 86_400_001;
    assert.equal(slowNames(slow([`   ✓ a ${day}ms`], { ms: day })), undefined);
    const many = Array.from({ length: 201 }, (_, n) => `   ✓ ${n} 40000ms`);
    assert.equal(slowNames(slow(many.slice(1)))?.length, 5);
    assert.equal(slowNames(slow(many)), undefined);
    assert.equal(slowNames(slow(['   ✓ \uFFFD 40000ms'])), undefined);
    // Cut there, it would look like a slow test.
    const start = `   ✓ ${'x'.repeat(4096 - 13)} 40000ms`;
    assert.deepEqual(slowNames(slow([start])), [], 'nobody reads that name');
    assert.equal(slowNames(slow([`${start} 300ms`])), undefined);
  });

  it('believes a slow test only if the next line is whole and of Vitest', () => {
    // The last line of a name has the real time, and these two are one name.
    for (const next of [
      'stdout | x 1ms',
      'stderr | b.test.js > y 1ms',
      '   ✓ x',
    ]) {
      const rows = ['   ✓ healthy 400000ms', next, '   ✓ c 42000ms'];
      assert.ok(
        !slowNames(slow(rows, { ms: 500_000 }))?.includes('healthy'),
        next
      );
    }
    for (const next of ['stdout | a.test.js', 'stderr | a.test.js > c > d']) {
      const output = slow(['   ✓ a 40000ms', '', next]);
      assert.deepEqual(slowNames(output), ['a'], next);
    }
  });

  it('claims no suite above a slow test that it cannot prove', () => {
    // A program beside Vitest printed two spaces before the line of "later".
    const rows = ['   ✓ cart (8)', '     ✓ b 40000ms', '     ✓ later 41000ms'];
    assert.deepEqual(slowNames(slow(rows)), ['… > later', '… > b']);
    // There is no suite above, and the reporter never prints one space more.
    for (const row of ['     ✓ a 40000ms', '         ✓ a 40000ms']) {
      assert.deepEqual(slowNames(slow([row, '   ✓ b 40000ms'])), ['b']);
    }
    assert.equal(slowNames(slow(['    ✓ a 40000ms'])), undefined);
    const all = [
      '   ✓ cart (9)',
      '     ✓ b 40000ms',
      '     ✓ totals (9)',
      '       ✓ c 41000ms',
      '     ✓ some (3)',
      '       ✓ d 42000ms',
    ];
    assert.deepEqual(slowNames(slow(all)), [
      'cart > … > d',
      'cart > totals > c',
      'cart > b',
    ]);
  });

  it('says nothing about suites that are deeper than anybody nests them', () => {
    assert.equal(nested(32)?.length, 1);
    assert.equal(nested(33), undefined);
  });

  it('finds the file below the folder that Vitest names', () => {
    /** @param {string} root - Of Vitest
     * @returns {string|undefined} */
    const file = root => {
      const { out, err } = slow(['   ✓ a 40000ms']);
      return read({ out: out.replace(SHOP, root), err }, 0)?.tests[0].file;
    };
    assert.equal(file(SHOP), 'a.test.js');
    assert.equal(file(`${SHOP}/red`), '', 'no such file');
    assert.equal(file('/etc'), '');
  });

  it('reads no version that nobody has looked at', () => {
    const { out, err } = vitest('5-red');
    for (const [version, known] of /** @type {const} */ ([
      ['4.0.0', true],
      ['10.0.0-beta.1', true],
      ['3.2.4', false],
      ['0.34.6', false],
    ])) {
      const other = swap(out, 'v5.1.2', `v${version}`);
      assert.equal(Boolean(read({ out: other, err })), known, version);
    }
  });

  it('leaves out names that it cannot tell from others', () => {
    const fails = [' FAIL  a.test.js > one > x', ' FAIL  a.test.js > two > x'];
    const rows = ['     × x 40000ms', '     × x 1ms'];
    assert.deepEqual(
      listOf(fails, rows),
      [
        ['one > x', undefined],
        ['two > x', undefined],
      ],
      'nobody knows which one was slow'
    );
    assert.deepEqual(listOf([fails[0]], [rows[0]]), [['one > x', 40_000]]);
    assert.deepEqual(listOf([fails[0], fails[0]], rows), []);
    assert.equal(listOf(fails, [rows[0]]), undefined);
    const many = Array.from({ length: 201 }, (_, n) => `${n}`);
    /** @param {string[]} own - Names
     * @returns {number|undefined} How many are named */
    const listed = own =>
      listOf(
        own.map(name => ` FAIL  a.test.js > ${name}`),
        own.map(name => `   × ${name} 1ms`)
      )?.length;
    assert.equal(listed(many.slice(1)), 20);
    assert.equal(listed(many), undefined);
    assert.equal(listOf([fails[0]], ['     × y 1ms']), undefined);
    // The name goes on in the next line.
    assert.equal(listOf([' FAIL  a.test.js > two'], ['   × two']), undefined);
    assert.deepEqual(
      listOf(
        [' FAIL  a.test.js > x (1st retry) (initial run, 2nd retry)'],
        ['   × x (1st retry) 1ms (retry x2)']
      ),
      [['x (1st retry)', undefined]]
    );
  });
});

describe('Playwright', () => {
  const red = [
    ['failed', 'red/cart.spec.mjs', 'cart › totals › shows the discount'],
    ['failed', 'red/cart.spec.mjs', 'sends @mail'],
    ['failed', 'red/mail.spec.mjs', 'sends'],
  ];

  const back = ['flaky', 'red/cart.spec.mjs', 'cart › totals › comes back'];

  it('reads the output of its reporters, and names a test flaky only if it passed too', () => {
    const said = read(playwright('red'));
    assert.deepEqual(sums(said), ['playwright', 6, 3, 2]);
    // The other one that Playwright counts was skipped when it ran again.
    assert.deepEqual(named(said), [...red, back]);
    assert.deepEqual(seenSchema.parse(said), said);
    assert.ok(said);
    const { names, tests, ...rest } = said;
    assert.match(String(names), /^[a-f0-9]{64}$/);
    for (const name of ['dot', 'line', 'github']) {
      // They print no times, and no line for each test.
      const failed = tests.filter(test => test.result === 'failed');
      const other = { ...rest, tests: failed, untimed: true };
      assert.deepEqual(read(playwright(name)), other, name);
    }
    for (const size of [1, 7]) {
      assert.deepEqual(read(playwright('red'), 1, { size }), said);
    }
    for (const code of [0, 2, null]) {
      assert.equal(read(playwright('red'), code), undefined);
    }
    const flaky = read(playwright('flaky'), 0);
    assert.deepEqual(sums(flaky), ['playwright', 2, 0, 1]);
    assert.deepEqual(named(flaky), [back]);
  });

  it('names the project, with colors too', () => {
    const said = read(playwright('colors'));
    assert.deepEqual(sums(said), ['playwright', 12, 6, 4]);
    assert.deepEqual(
      named(said),
      ['desk top', 'phone']
        .flatMap(name =>
          [...red, back].map(([result, file, path]) => [
            result,
            file,
            `[${name}] ${path}`,
          ])
        )
        .toSorted((a, b) => a.join(' ').localeCompare(b.join(' ')))
    );
  });

  it('names a slow test that passed', () => {
    const { out, err } = playwright('green');
    const said = read({ out, err }, 0);
    assert.deepEqual(sums(said), ['playwright', 4, 0, 0]);
    assert.deepEqual(
      said?.tests.map(({ name, durationMs }) => [name, durationMs]),
      [['cart › waits for the bank', 31_000]]
    );
    /** @param {string} part - What to change
     * @param {string} by - What stands there then
     * @returns {(string|number|undefined)[][]|undefined} */
    const names = (part, by) =>
      read({ out: swap(out, part, by), err }, 0)?.tests.map(
        ({ name, durationMs }) => [name, durationMs]
      );
    assert.deepEqual(names('31.0s', '1.5m'), [
      ['cart › waits for the bank', 90_000],
    ]);
    assert.deepEqual(names('31.0s', '30.0s'), []);
    // It was expected to fail, and did.
    const known = swap(out, /✓( {2}1 .*)1ms/, '✘  1 a.js:1:1 › x (50.0s');
    assert.equal(read({ out: known, err }, 0)?.tests.length, 1);
    // One that passed only when it ran again is no usual pass.
    const flaky = playwright('flaky').out;
    const late = swap(flaky, /(?<=#1\) \()\d+ms/, '50.0s');
    assert.deepEqual(
      read({ out: late, err }, 0)?.tests.map(test => test.result),
      ['flaky'],
      'and no slow one'
    );
    // What follows can belong to its name.
    assert.deepEqual(names('(31.0s)', '(31.0s)\n x (1ms)'), []);
    assert.deepEqual(names('(31.0s)', '(31.0s)\n\n x (1ms)'), []);
    assert.deepEqual(
      names('says a word (0ms)', 'says a word (40.0s)')?.length,
      2
    );
    const twice = swap(out, 'cart › is empty', 'cart › waits for the bank');
    assert.deepEqual(
      read({ out: twice.replaceAll(/:\d+:\d+ /g, ':1:1 '), err }, 0)?.tests,
      [],
      'nobody can tell them apart'
    );
  });

  it('believes a slow test only if the next line is whole and of Playwright', () => {
    const { out, err } = playwright('green');
    /** @param {string} next - Line after the slow test
     * @returns {string[]|undefined} */
    const names = next =>
      read(
        { out: swap(out, '(31.0s)\n', `(31.0s)\n${next}\n`), err },
        0
      )?.tests.map(test => test.name);
    for (const next of [
      '  1) x (0ms)',
      '  7 y (0ms)',
      '  1) green/cart.spec.mjs:9:9 › no such failure ───',
      '  Slow test file: x\n z (0ms)',
    ]) {
      assert.deepEqual(names(next), [], next);
    }
    // What the reporter prints about slow files comes after all tests.
    const hint =
      '  Slow test file: green/cart.spec.mjs (5.1m)\n  Consider running tests from slow files in parallel. See: https://playwright.dev/docs/test-parallel\n';
    const last = swap(out, 'says a word (0ms)\n', 'says a word (40.0s)\n');
    const hinted = {
      out: swap(last, '\n  1 skipped', `\n${hint}  1 skipped`),
      err,
    };
    assert.equal(read(hinted, 0)?.tests.length, 2);
    // The error of a failed test, which the list at the end has too.
    const before = '› is told (retry #1)\n';
    const row = '  ✓  15 red/mail.spec.mjs:9:1 › takes long (40.0s)\n';
    const more = [
      [before, before + row],
      ['Running 8', 'Running 9'],
      ['  1 passed', '  2 passed'],
    ].reduce((all, [part, by]) => swap(all, part, by), playwright('red').out);
    const seen = read({ out: more, err });
    assert.deepEqual(
      seen?.tests
        .filter(test => test.result === 'passed')
        .map(test => test.name),
      ['takes long']
    );
  });

  it('takes nothing for a title that a test printed before its line', () => {
    // One printed "  ✓  2 " without a line end, and then something on stderr.
    const { out } = playwright('glued');
    assert.equal(read({ out, err: 'ready\n' }, 0), undefined);
    const right = swap(out, '  ✓  2   ✓  2 ', '  ✓  2 ');
    assert.equal(read({ out: right, err: '' }, 0)?.tests[0].name, 'pays');
    for (const before of [
      '  ✘  2 ',
      '  ✓  2 half a na',
      '  ✓  7 x',
      '  ',
      'x',
    ]) {
      const other = swap(right, '  ✓  2 ', `${before}  ✓  2 `);
      assert.equal(read({ out: other, err: '' }, 0), undefined, before);
    }
  });

  it('says nothing of a run without times, unless a test failed', () => {
    const { out, err } = playwright('green');
    const dots = out.replaceAll(/^ {2}[✓✘-] .*\n/gm, '');
    assert.notEqual(dots, out);
    assert.equal(read({ out: dots, err }, 0), undefined);
  });

  it('says nothing if any number, name or line differs', () => {
    const { out, err } = playwright('red');
    /** @param {string} other
     * @returns {Said} */
    const say = other => read({ out: other, err });
    assertExact(
      out,
      /^(?:Running| {2}[✓✘-] | {2}\d+ | {4}red\/)/,
      say,
      // The last line of all, if it repeats a test: nothing counts those.
      /is told \(retry/
    );
    const at = out.lastIndexOf('shows the discount');
    const other = `${out.slice(0, at)}hides${out.slice(at + 5)}`;
    assert.equal(say(other), undefined, 'a name that no test has');
    const order = out.replace(
      /( {2}\d+ skipped\n)( {2}\d+ did not run\n)/,
      '$2$1'
    );
    assert.notEqual(order, out);
    assert.equal(say(order), undefined);
  });

  it('says nothing if it was stopped, or something failed beside the tests', () => {
    const stopped = playwright('stopped');
    assert.equal(read(stopped), undefined);
    const { out, err } = playwright('red');
    const cut = swap(out, '  2 flaky\n', '  2 interrupted\n');
    assert.equal(read({ out: cut, err }), undefined);
    for (const line of [
      '  1 error was not a part of any test, see above for details',
      'All fine',
      '  ✓  1 a.spec.mjs:1:1 › x (1ms)',
      '::error::x',
    ]) {
      assert.equal(read({ out: `${out}${line}\n`, err }), undefined, line);
    }
  });

  it('says nothing if its list and its totals differ', () => {
    const green = playwright('green').out;
    assertExact(green, /^(?:Running| {2}[✓✘-] | {2}\d+)/, other =>
      read({ out: other, err: '' }, 0)
    );
    const more = '  ✓  6 green/cart.spec.mjs:1:1 › x (1ms)\n\n  1 skipped';
    const other = swap(green, '\n  1 skipped', more);
    assert.equal(read({ out: other, err: '' }, 0), undefined);
    const twice = swap(green, '  ✓  2 ', '  ✓  1 ');
    assert.equal(read({ out: twice, err: '' }, 0), undefined);
    const days = swap(green, '31.0s', '1.5d');
    assert.equal(read({ out: days, err: '' }, 0), undefined);
    const { out } = playwright('red');
    const flaky = swap(out, / {4}(?=\S+ › cart › totals › gives up ─)/, '');
    assert.equal(read({ out: flaky, err: '' }), undefined);
  });

  it('says nothing if a name is missing, too long or broken, or if there are too many', () => {
    assert.equal(sayFailing(['a.js:1:1 › x', 'a.js:2:1 › y'])?.tests.length, 2);
    assert.equal(sayFailing(['a.js:1:1 › x'], 2), undefined);
    assert.equal(sayFailing([`a.js:1:1 › ${'x'.repeat(5000)}`]), undefined);
    // Cut at a space, it would look like a whole one.
    const cut = `a.js:1:1 › ${'x'.repeat(4096 - 16)} ${'x'.repeat(9)}`;
    assert.equal(sayFailing([cut]), undefined);
    assert.equal(sayFailing(['a.js:1:1 › \uFFFD']), undefined);
    const many = Array.from({ length: 201 }, (_, n) => `a.js:${n}:1 › ${n}`);
    assert.equal(sayFailing(many.slice(1))?.failed, 200);
    assert.equal(sayFailing(many), undefined);
    const lines = many.map((row, n) => `  ✓  ${n + 1} ${row} (40.0s)`);
    assert.equal(sayPassing(lines.slice(0, 200))?.tests.length, 5);
    assert.equal(sayPassing(lines), undefined);
    const [first] = lines;
    assert.equal(
      sayPassing([swap(first, '› 0', `› ${'x'.repeat(5000)}`)]),
      undefined
    );
    assert.equal(sayPassing([swap(first, '› 0', '› \uFFFD')]), undefined);
  });

  it('says nothing about several runs', () => {
    const { out } = playwright('red');
    const green = playwright('green').out;
    for (const [first, second] of [
      [out, out],
      [green, out],
      [out, green],
    ]) {
      assert.equal(read({ out: first + second, err: '' }), undefined);
      assert.equal(read({ out: first, err: second }), undefined);
    }
    for (const line of [
      '  1 failed',
      '  3 passed (1.0s)',
      'Running 3 tests using 1 worker',
      '  -  1 invented',
      '      Tests  1 failed (1)',
      'ℹ tests 3',
    ]) {
      const other = swap(out, '\n\n  ✓', `\n\n${line}\n  ✓`);
      assert.equal(read({ out: other, err: '' }), undefined, line);
    }
  });

  it('takes no folder for a project', () => {
    const rows = ['[id].spec.mjs:1:1 › a', '[id]/x.spec.mjs:1:1 › [b] › c'];
    assert.deepEqual(
      read({ out: failing(rows), err: '' })
        ?.tests.map(test => test.name)
        .toSorted(),
      ['[b] › c', 'a']
    );
  });
});

it('goes on reading one runner where another gives up', () => {
  // A line that no other reader can bear, from a test that prints it.
  const { out, err } = vitest('5-red');
  const noise = '✖ no\n  1) a.spec.mjs:1:1 › x\n   ▶ y\n  -  1 foo\n';
  assert.deepEqual(read({ out: noise + out, err }), read({ out, err }));
});

it('stops if there is nothing left to read for', () => {
  const seen = seenTests();
  // One line for each of the readers.
  seen.output(
    Buffer.from(
      '✖ failing tests:\nℹ tests x\n ▶ y\n   ▶ z\n⎯ Failed Suites 1 ⎯\n  1 failed\nx\n'
    )
  );
  const spent = seen.spentMs();
  assert.ok(spent > 0);
  seen.output(Buffer.from('x\n'.repeat(1000)));
  assert.equal(seen.spentMs(), spent);
});

it('compares many long names without a stop', () => {
  const names = Array.from(
    { length: 200 },
    (_, n) => `${' (1st retry)'.repeat(320)}${n}`
  );
  const out = [
    ' RUN  v5.1.2 /work',
    ' ❯ a.test.js (200 tests | 200 failed) 9ms',
    ...names.map(name => `     × ${name} 1ms`),
    ' Test Files  1 failed (1)',
    '      Tests  200 failed (200)',
    '   Duration  1.0s',
  ].join('\n');
  const fails = names.map(name => ` FAIL  a.test.js > s > ${name}`);
  const seen = seenTests();
  seen.output(Buffer.from(out));
  seen.error(Buffer.from(`⎯⎯ Failed Tests 200 ⎯⎯\n${fails.join('\n')}`));
  const begun = performance.now();
  const said = seen.end(1, { cwd: '/work', mask: String });
  // Nobody reads such a name, and looking for secrets in it takes long.
  assert.deepEqual([said?.failed, said?.tests], [200, []]);
  // It took half a second.
  assert.ok(performance.now() - begun < 250);
});

/** @param {string[]} names
 * @returns {string} */
const digestOf = names => hash('sha256', JSON.stringify(names.toSorted()));

describe('what tells that two runs ran the same tests', () => {
  it('is none for Vitest, which prints no name of a test that passed', () => {
    for (const name of ['4-red', '5-red', '5-green', '5-projects']) {
      const said = read(vitest(name), name.endsWith('green') ? 0 : 1);
      assert.ok(said, name);
      assert.equal(said.names, undefined, name);
      assert.ok(said.tests.every(test => !test.shared));
    }
  });

  it('is for Playwright each title that passed or failed, once', () => {
    const file = 'red/cart.spec.mjs';
    const ran = [
      `${file}:3:3 › cart › is empty`,
      `${file}:5:5 › cart › totals › shows the discount`,
      `${file}:6:5 › cart › totals › comes back`,
      `${file}:7:5 › cart › totals › gives up`,
      `${file}:14:1 › sends @mail`,
      'red/mail.spec.mjs:3:1 › sends',
    ];
    assert.equal(read(playwright('red'))?.names, digestOf(ran));
    assert.ok(read(playwright('red'))?.tests.every(test => !test.shared));
    // As two projects without a name print the same test.
    const red = playwright('red');
    const skip = '  -  14 red/mail.spec.mjs:6:1 › is told (retry #1)\n';
    /** @param {string} title - Printed once more, as a test that was skipped
     * @returns {ReturnType<typeof read>} What the run says then */
    const twice = title =>
      read({
        out: [
          [skip, `${skip}  -  15 ${title}\n`],
          ['Running 8', 'Running 9'],
          ['  1 skipped', '  2 skipped'],
        ].reduce((out, [part, by]) => swap(out, part, by), red.out),
        err: red.err,
      });
    const shared = twice('red/mail.spec.mjs:3:1 › sends')?.tests;
    assert.deepEqual(
      shared?.filter(test => test.shared).map(test => test.name),
      ['sends']
    );
    const back = 'red/cart.spec.mjs:6:5 › cart › totals › comes back';
    assert.ok(twice(back)?.tests.every(test => test.result !== 'flaky'));
    for (const name of ['dot', 'line', 'github']) {
      assert.equal(read(playwright(name))?.names, undefined, name);
    }
    // A title with a line break has its time in the next line.
    const { out, err } = playwright('green');
    const cut = swap(out, 'says a word (0ms)', 'says a\nword (0ms)');
    const broken = read({ out: cut, err }, 0);
    assert.ok(broken);
    assert.equal(broken.names, undefined);
  });
});
