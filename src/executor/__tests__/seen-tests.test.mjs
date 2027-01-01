/** @import { TestContext } from 'node:test' */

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
import { after, it } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';

import { scrubText } from '#core/scrub.mjs';

import { seenSchema } from '../check-evidence.mjs';
import { seenTests } from '../seen-tests.mjs';

const FOLDER = join(import.meta.dirname, '../../__tests__/fixtures/seen');
/** A checkout with the files that the output names. */
const SHOP = mkdtempSync(join(tmpdir(), 'vsp-shop-'));
after(() => rmSync(SHOP, { recursive: true }));
for (const file of [
  'a.test.mjs',
  'b.test.mjs',
  'red/cart.test.mjs',
  'red/mail.test.mjs',
  'packages/a/test/x.test.mjs',
]) {
  mkdirSync(dirname(join(SHOP, file)), { recursive: true });
  writeFileSync(join(SHOP, file), '');
}
/** What `node --test` printed, with only the folder changed.
 * @param {string} name - Version and tests
 * @returns {string} */
const recorded = name =>
  readFileSync(join(FOLDER, `node-${name}.txt`), 'utf8').replaceAll(
    '/work/shop',
    SHOP
  );

/** @param {string|Buffer} text - Standard output
 * @param {number|null} [code] - Exit code
 * @param {{size?:number,stderr?:string,mask?:(text:string)=>string}} [more] - Bytes of a chunk, and what else there is
 * @returns {ReturnType<ReturnType<typeof seenTests>['end']>} */
function read(text, code = 1, { size = 65_536, stderr = '', mask } = {}) {
  const seen = seenTests();
  const bytes = Buffer.from(text);
  for (let start = 0; start < bytes.length; start += size) {
    seen.output(bytes.subarray(start, start + size));
  }
  seen.error(Buffer.from(stderr));
  return seen.end(code, {
    cwd: SHOP,
    mask: mask ?? (value => scrubText(value, Infinity)),
  });
}
/** @param {ReturnType<typeof read>} seen
 * @returns {(string|number|undefined)[][]|undefined} What people see of it */
const named = seen =>
  seen?.tests
    .map(({ file, name, result }) => [result, file, name])
    .toSorted((a, b) => a.join('').localeCompare(b.join('')));

/** Output of the reporter around some tests at the top.
 * @param {string[]} lines - Result lines
 * @param {{fail?:string[],skipped?:number,todo?:number}} [more] - The list at the end, and other totals
 * @returns {string} */
function output(lines, { fail = [], skipped = 0, todo = 0 } = {}) {
  const pass = lines.length - fail.length - skipped - todo;
  const list = fail.flatMap((line, n) => [
    `test at a.test.mjs:${n + 1}:1`,
    line,
    '  Error: no',
    `      at file://${SHOP}/a.test.mjs:${n + 1}:20`,
    '',
  ]);
  return [
    ...lines,
    `ℹ tests ${lines.length}`,
    'ℹ suites 0',
    `ℹ pass ${pass}`,
    `ℹ fail ${fail.length}`,
    'ℹ cancelled 0',
    `ℹ skipped ${skipped}`,
    `ℹ todo ${todo}`,
    'ℹ duration_ms 12.5',
    ...(fail.length ? ['', '✖ failing tests:', '', ...list] : []),
    '',
  ].join('\n');
}
/** A mask that cannot do its work. */
const unable = () => {
  throw new Error('no mask');
};
const good = output(['✔ adds (1.5ms)', '✖ breaks (2ms)'], {
  fail: ['✖ breaks (2ms)'],
});

for (const version of ['24', '26']) {
  it(`reads the output of Node ${version}`, () => {
    const green = read(recorded(`${version}-green`), 0);
    assert.ok(green);
    const { tests, ...sums } = green;
    assert.deepEqual(sums, { format: 'node', ran: 7, failed: 0, flaky: 0 });
    assert.deepEqual(named(green), [
      ['passed', '', 'cart / totals / waits for the bank'],
    ]);
    assert.ok(Number(tests[0].durationMs) > 31_000);

    const red = read(recorded(`${version}-red`));
    assert.ok(red);
    assert.deepEqual([red.ran, red.failed, red.flaky], [5, 3, 0]);
    assert.deepEqual(named(red), [
      ['failed', 'red/cart.test.mjs', 'cart / totals / shows the discount'],
      ['failed', 'red/mail.test.mjs', 'sends'],
    ]);
    assert.ok(red.tests.every(test => test.durationMs === undefined));
    for (const seen of [green, red]) {
      assert.deepEqual(seenSchema.parse(seen), seen);
    }
  });

  it(`reads Node ${version} alike with colors, CRLF and any chunks`, () => {
    const text = recorded(`${version}-red`);
    const plain = read(text);
    assert.ok(plain);
    assert.deepEqual(read(recorded(`${version}-colors`)), plain);
    assert.deepEqual(read(text.replaceAll('\n', '\r\n')), plain);
    for (const size of [1, 7, 1000]) {
      assert.deepEqual(read(text, 1, { size }), plain, String(size));
    }
    const other = text
      .replaceAll(':6:5', ':60:5')
      .replaceAll(/\d+\.\d+ms/g, time => `1${time}`);
    assert.deepEqual(read(other), plain, 'neither lines nor times name a test');
  });

  it(`says nothing of Node ${version} where its own words do not add up`, () => {
    // Cancelled, a file that cannot load, and a test whose subtest failed.
    for (const name of ['cancel', 'load', 'parent']) {
      assert.equal(read(recorded(`${version}-${name}`)), undefined, name);
    }
  });
}

it('names a file only if the error has its whole path, and it is there', () => {
  const text = output(['✖ x (1ms)'], { fail: ['✖ x (1ms)'] }).replaceAll(
    'a.test.mjs',
    'test/x.test.mjs'
  );
  /** @param {string} from - Folder that the error names
   * @returns {string|undefined} */
  const file = from =>
    read(text.replace(`file://${SHOP}/`, from))?.tests[0].file;
  const own = 'packages/a/test/x.test.mjs';
  assert.equal(file(`file://${SHOP}/packages/a/`), own);
  assert.equal(file(`TestContext.<anonymous> (${SHOP}/packages/a/`), own);
  assert.equal(file(`file://${SHOP}/`), '', 'no such file');
  assert.equal(file('file:///etc/'), '');
  assert.equal(file(''), '', 'no path');
  assert.equal(
    file(
      `file://${SHOP}/packages/b/test/x.test.mjs:1:1 file://${SHOP}/packages/a/`
    ),
    '',
    'two packages'
  );
  const ids = ['packages/a/', 'packages/b/'].map(
    folder => read(text.replace(`${SHOP}/`, `${SHOP}/${folder}`))?.tests[0].id
  );
  assert.equal(ids[0], ids[1], 'the id is by what the runner printed');
});

/** Output with more lines between the results.
 * @param {string[]} lines - Result lines, and those that belong to them
 * @param {string[]} [fail] - Failed ones, as they are listed
 * @returns {unknown[]|undefined} */
const names = (lines, fail = []) => {
  const results = lines.filter(line => /^ *[✔✖]/.test(line));
  const suites = lines.filter(line => line.startsWith('▶')).length;
  const text = output(results, { fail })
    .replace(results.join('\n'), lines.join('\n'))
    .replace(/^ℹ tests \d+$/m, `ℹ tests ${results.length - suites}`)
    .replace('ℹ suites 0', `ℹ suites ${suites}`)
    .replace(
      /^ℹ pass \d+$/m,
      `ℹ pass ${results.length - suites - fail.length}`
    );
  return read(text, Number(fail.length > 0))?.tests.map(test => test.name);
};

it('leaves out a test or a suite whose name has several lines', () => {
  assert.deepEqual(names(['✔ a (90000ms)', '✔ b', 'c (90000ms)']), ['a']);
  // It took 0.1 ms, and its name ends with a line.
  assert.deepEqual(names(['✔ healthy (90000ms)', ' (0.1ms)']), []);
  const red = ['✖ a (1ms)', '✖ fine (1ms)', ' x (0.2ms)', '✖ says', 'so (3ms)'];
  assert.deepEqual(
    names(red, ['✖ a (1ms)', '✖ fine (1ms)\n x (0.2ms)', '✖ says\nso (3ms)']),
    ['a']
  );
  const suites = ['1 seats', '2 seats'].flatMap(line => [
    '▶ plan',
    line,
    '  ✔ bills (40000ms)',
    '✔ plan',
    `${line} (40001ms)`,
  ]);
  assert.deepEqual(names([...suites, '✔ a (90000ms)']), ['a']);
});

for (const version of ['24', '26']) {
  it(`names no test of Node ${version} by what a test printed before its line`, () => {
    // One printed "  ✔ ready" without a line end.
    const text = recorded(`${version}-glued`);
    const seen = read(text, 0);
    assert.equal(seen?.ran, 2);
    assert.deepEqual(named(seen), [
      ['passed', '', 'cart / waits for the bank'],
    ]);
    for (const [part, by] of [
      ...['✖', '⚠', '﹣', '▶'].map(sign => ['ready  ✔', `ready  ${sign}`]),
      ['ready  ✔', '  ✔'],
      ['ready  ✔', 'half a na  ✔'],
      ['ready  ✔', 'ready (90000ms) #   ✔'],
    ]) {
      const other = text.replace(part, by);
      assert.notEqual(other, text);
      assert.deepEqual(read(other, 0), seen, by);
    }
    for (const sign of ['✖', '⚠', '﹣', '▶']) {
      const other = text.replace('✔ ready', `${sign} ready`);
      const left = named(read(other, 0)) ?? [];
      assert.ok(left.length < 2, sign);
      assert.ok(!JSON.stringify(left).includes('pays'), sign);
    }
    // Without a sign in front, a result is missing.
    const half = text.replace('  ✔ ready  ✔', 'half a na  ✔');
    assert.notEqual(half, text);
    assert.equal(read(half, 0), undefined);
  });

  it(`takes no suite of Node ${version} for a test in itself`, () => {
    // It printed two spaces, so its last line looks like one of its tests.
    const text = recorded(`${version}-shifted`);
    assert.equal(read(text, 0), undefined);
    const right = text.replace('  ✔ cart', '✔ cart');
    assert.deepEqual(named(read(right, 0)), [
      ['passed', '', 'cart / waits a bit'],
    ]);
    // Neither does the next one begin where it should.
    const next = right.replace('ℹ tests', '  ✔ x (1ms)\nℹ tests');
    assert.equal(
      read(next.replace('tests 2', 'tests 3').replace('pass 2', 'pass 3'), 0),
      undefined
    );
    const open = text.replace('ℹ tests', '▶ cart\n✔ cart (1ms)\nℹ tests');
    assert.equal(
      read(open.replace('suites 1', 'suites 2'), 0),
      undefined,
      'a suite that begins while the last one is open'
    );
  });
}

it('names a failed test with a sign in it, but no slow one', () => {
  const lines = ['✖ a ✔ b (2ms)', '✔ a ✔ b (40000ms)', '✔ ok✔! (50000ms)'];
  const seen = read(output(lines, { fail: [lines[0]] }));
  assert.deepEqual(seen?.tests.map(test => test.name).toSorted(), [
    'a ✔ b',
    'ok✔!',
  ]);
});

it('says nothing if Node reports an error beside the tests', () => {
  for (const error of [
    '50.00% function coverage does not meet threshold of 90%.',
    'Test "leaks" at a.test.mjs:1:1 generated asynchronous activity after the test ended.',
  ]) {
    const text = good.replace(
      '\n\n✖ failing',
      `\nℹ Error: ${error}\n\n✖ failing`
    );
    assert.notEqual(text, good);
    assert.equal(read(text), undefined);
  }
});

it('says nothing if any number, name or line differs', () => {
  assert.ok(read(good));
  const lines = good.trimEnd().split('\n');
  for (const [n, line] of lines.entries()) {
    if (!line.trim() || line.startsWith('  ') || line.includes('duration_ms')) {
      continue;
    }
    const without = lines.toSpliced(n, 1).join('\n');
    assert.equal(read(without), undefined, `without ${line}`);
    const twice = lines.toSpliced(n, 0, line).join('\n');
    if (!line.startsWith('test at')) {
      assert.equal(read(twice), undefined, `twice ${line}`);
    }
    if (/^ℹ \w+ \d+$/.test(line)) {
      const more = line.replace(/\d+$/, count => String(Number(count) + 1));
      const changed = lines.with(n, more).join('\n');
      assert.equal(read(changed), undefined, more);
    }
  }
  assert.equal(read(good.replace('✖ breaks (2', '✖ brakes (2')), undefined);
});

it('goes by the exit code too', () => {
  const green = output(['✔ adds (1ms)']);
  assert.ok(read(green, 0));
  for (const code of [1, 2, 127, null]) {
    assert.equal(read(green, code), undefined);
  }
  for (const code of [0, 2, 137, null]) {
    assert.equal(read(good, code), undefined);
  }
});

it('says nothing about several runs, or a run that somebody else quotes', () => {
  const green = output(['✔ adds (1ms)']);
  assert.equal(read(green + green, 0), undefined);
  assert.equal(read(green + good), undefined);
  assert.equal(read(good + green), undefined);
  for (const sum of [
    ' Test Files  1 passed (1)',
    '      Tests  1 failed | 5 passed (7)',
    'Tests:       1 failed, 5 passed, 6 total',
    '  5 passed (1.2s)',
    '  5 passing (10ms)',
    '==== 2 failed, 5 passed in 1.20s ====',
    '# tests 5',
    'ok  \tshop/cart\t0.01s',
    'test result: ok. 5 passed',
    '5 examples, 0 failures',
  ]) {
    assert.equal(read(`${sum}\n${green}`, 0), undefined, sum);
    assert.equal(read(`${green}${sum}\n`, 0), undefined, sum);
    assert.equal(read(green, 0, { stderr: `${sum}\n` }), undefined, sum);
  }
  // Whoever prints the output of Node has something to say after it.
  assert.equal(read(`${green}Everything is fine\n`, 0), undefined);
  assert.equal(read(`${good}Something is wrong\n`), undefined);
  assert.ok(read(`> shop@1.0.0 test\n> node --test\n\n${green}`, 0));
  assert.ok(read(green, 0, { stderr: 'npm notice\n' }));
});

it('believes no test that prints lines of the reporter', () => {
  for (const line of [
    'ℹ fail 0',
    'ℹ tests 2',
    '✔ invented (90000ms)',
    '✖ invented (3ms)',
    '▶ invented',
    '✖ failing tests:',
  ]) {
    assert.equal(read(`${line}\n${good}`), undefined, line);
  }
  // Its line is lost behind a text without an end.
  assert.equal(read(good.replace('✔ adds', 'dots...✔ adds')), undefined);
  const odd = ['ℹ fail 0', '✖ failing tests:', 'test at x:1:1', 'a (3ms)'];
  const failing = odd.map(name => `✖ ${name} (2ms)`);
  const seen = read(output(failing, { fail: failing }));
  assert.deepEqual(seen?.tests.map(test => test.name).toSorted(), [
    'a (3ms)',
    'test at x:1:1',
    'ℹ fail 0',
    '✖ failing tests:',
  ]);
});

it('reads over bytes that are no text, but not in a line that counts', () => {
  const noise = Buffer.from([0xff, 0x80, 0x9b, 0xe2, 0x0a]);
  const text = Buffer.from(good);
  assert.deepEqual(read(Buffer.concat([noise, text])), read(good));
  const at = text.indexOf('breaks');
  const broken = Buffer.from(text);
  broken[at] = 0xff;
  broken[text.lastIndexOf('breaks')] = 0xff;
  assert.equal(read(broken), undefined);
});

it('over a limit it says nothing at all, not even what it read', async t => {
  const green = output(['✔ adds (1ms)']);
  await t.test('of bytes', () => {
    const seen = seenTests();
    seen.output(Buffer.from(green));
    // Long lines, so that this is not over the limit of time first.
    const blank = Buffer.alloc(1024 * 1024, `${' '.repeat(1023)}\n`);
    for (let i = 0; i < 64; i++) {
      seen.output(blank);
    }
    assert.equal(seen.end(0, { cwd: '/', mask: String }), undefined);
  });
  await t.test('of time, which is known', (/** @type {TestContext} */ own) => {
    let now = 0;
    // Each look at the clock takes a millisecond, and each line needs one.
    own.mock.method(performance, 'now', () => now++);
    const seen = seenTests();
    const place = { cwd: '/', mask: String };
    seen.output(Buffer.from('\n'.repeat(100_000)));
    assert.ok(seen.spentMs() < 1100, 'also inside of one chunk');
    const spent = seen.spentMs();
    seen.output(Buffer.from(green));
    assert.equal(seen.end(0, place), undefined);
    assert.equal(seen.spentMs(), spent, 'and it stops there');
    // All checks of a job share the time.
    const next = seenTests(spent);
    next.output(Buffer.from(green));
    assert.equal(next.end(0, place), undefined);
    assert.equal(next.spentMs(), 0);
  });
  await t.test('whatever a name looks like', () => {
    const times = ' (1ms) # '.repeat(300);
    for (const [start, end] of [
      [`✔ ${times}\u2028`, ' (1ms)'],
      [`✖ a${times}\u2028`, 'x (1ms)'],
    ]) {
      const one = `${start}${'\n'.repeat(1300)}${end}\n`;
      const seen = seenTests();
      const begun = performance.now();
      seen.output(Buffer.from(one.repeat(16)));
      // It took 14 seconds, and nothing else runs meanwhile.
      assert.ok(performance.now() - begun < 1500);
    }
  });
  await t.test('of a line, if it counts', () => {
    const long = 'x'.repeat(5000);
    assert.ok(read(`${long}\n${green}`, 0));
    assert.ok(read(good.replace('  Error: no', `  Error: ${long}`)));
    // Cut there, it would look like a fast test.
    const slow = `✔ ${'x'.repeat(4096 - 8)} (3ms) more (40000ms)`;
    assert.equal(read(output([slow]), 0), undefined);
    const name = `✖ ${long} (2ms)`;
    assert.equal(read(output([name], { fail: [name] })), undefined);
  });
  await t.test('of lines', () => {
    const more = Array.from({ length: 201 }, (_, n) => `✖ case ${n} (2ms)`);
    const most = more.slice(1);
    const seen = read(output(most, { fail: most }));
    assert.equal(seen?.failed, 200);
    assert.equal(seen?.tests.length, 20);
    assert.equal(read(output(more, { fail: more })), undefined);
  });
});

it('keeps the five slowest tests over 30 seconds, and no suite', () => {
  const times = [31, 30, 45.5, 90, 33, 32, 34, 29.9];
  const lines = times.map((time, n) => `✔ case ${n} (${time * 1000}ms)`);
  const seen = read(output(lines), 0);
  assert.deepEqual(
    seen?.tests.map(({ name, durationMs }) => [name, durationMs]),
    [
      ['case 3', 90_000],
      ['case 2', 45_500],
      ['case 6', 34_000],
      ['case 4', 33_000],
      ['case 5', 32_000],
    ]
  );
  // A file without tests, as Node reports it.
  assert.deepEqual(read(output(['✔ a/b.test.mjs (90000ms)']), 0)?.tests, []);
  // Nobody can tell which file is slow.
  for (const other of [
    '✔ a (50000ms)',
    '✔ a (1ms)',
    '✔ ready✔ a (1ms)',
    '﹣ a (1ms) # SKIP',
  ]) {
    const skipped = Number(other.startsWith('﹣'));
    const same = output(['✔ a (40000ms)', other], { skipped });
    assert.deepEqual(read(same, 0)?.tests, []);
  }
});

it('holds up a check only by what it read and never waited for', async () => {
  const seen = seenTests();
  const text = Buffer.from('✔ a (1ms)\n'.repeat(6000));
  for (let i = 0; i < 5; i++) {
    seen.output(text);
  }
  const spent = seen.spentMs();
  assert.ok(spent > 0);
  assert.equal(seen.heldUpMs(), spent);
  await wait(20 + 2 * spent);
  assert.equal(seen.heldUpMs(), 0);
  seen.output(text);
  assert.ok(seen.heldUpMs() < seen.spentMs());
});

it('tells tests with one name apart by their file, or names none', () => {
  const lines = ['✖ works (1ms)', '✖ works (2ms)'];
  const text = output(lines, { fail: lines });
  const same = read(text);
  assert.deepEqual([same?.failed, same?.tests], [2, []], 'the same file');
  const apart = read(text.replace('at a.test.mjs:2', 'at b.test.mjs:2'));
  assert.equal(new Set(apart?.tests.map(test => test.id)).size, 2);
  const equal = output([lines[0], lines[0]], { fail: [lines[0], lines[0]] });
  assert.deepEqual(
    read(equal.replace('at a.test.mjs:2', 'at b.test.mjs:2'))?.tests,
    [],
    'nobody can say which line is which'
  );
});

it('leaves out a name with a secret, also behind colors and signs nobody sees', () => {
  const secret = 'made-up-secret-value';
  /** @param {string} value
   * @returns {string} */
  const mask = value => value.replaceAll(secret, '[redacted]');
  const half = secret.length / 2;
  /** @param {string} sign
   * @returns {string} */
  const split = sign => secret.slice(0, half) + sign + secret.slice(half);
  for (const spelled of [
    secret,
    split('\u001B[31m'),
    split('\u200B'),
    split('\u0007'),
    `${'x'.repeat(290)} ${secret}`,
  ]) {
    const line = `✖ opens ${spelled} (2ms)`;
    const lines = ['✖ breaks (2ms)', line];
    const seen = read(output(lines, { fail: lines }), 1, { mask });
    assert.equal(seen?.failed, 2, 'the sum stays');
    assert.deepEqual(
      seen?.tests.map(test => test.name),
      ['breaks']
    );
    assert.ok(!JSON.stringify(seen).includes(secret.slice(0, half)));
  }
  const token = '✖ sends token=abcdefgh12345678 (2ms)';
  assert.deepEqual(read(output([token], { fail: [token] }))?.tests, []);
});

it('cuts a long name', () => {
  const line = `✖ ${'name '.repeat(100)}(2ms)`;
  const [test] = read(output([line], { fail: [line] }))?.tests ?? [];
  assert.equal(test.name.length, 300);
});

it('never throws', () => {
  const seen = seenTests();
  seen.output(/** @type {any} */ (null));
  seen.output(Buffer.from(good));
  assert.equal(seen.end(1, { cwd: '/', mask: String }), undefined);
  assert.equal(read(good, 1, { mask: unable }), undefined);
});

/** @param {string[]} list - What passed or failed
 * @returns {string} The digest that a run of them gets */
const digestOf = list => hash('sha256', JSON.stringify(list.toSorted()));
/** @param {string[]} lines - Tests at the top
 * @param {{skipped?:number,todo?:number,fail?:string[]}} [more] - Totals
 * @returns {string|undefined} Digest of their names */
const digestIn = (lines, more) =>
  read(output(lines, more), Number(Boolean(more?.fail)))?.names;

it('keeps a SHA-256 of the sorted names of what passed or failed', () => {
  const lines = ['✔ b (1ms)', '✔ a (1ms)', '✔ b (2ms)'];
  assert.equal(digestIn(lines), digestOf(['a', 'b', 'b']), 'each is counted');
  assert.equal(digestIn(lines.toReversed()), digestOf(['a', 'b', 'b']));
  assert.notEqual(digestIn(lines.slice(1)), digestOf(['a', 'b', 'b']));
  const failing = ['✔ a (1ms)', '✖ b (1ms)'];
  assert.equal(digestIn(failing, { fail: [failing[1]] }), digestOf(['a', 'b']));
  assert.equal(
    digestIn(
      ['✔ a (1ms)', '﹣ x (1ms) # SKIP', '⚠ y (1ms) # TODO', '﹣ z (1ms) # no'],
      { skipped: 2, todo: 1 }
    ),
    digestOf(['a']),
    'a skipped test and a todo that fails did not pass'
  );
  const sums = read(output(lines), 0);
  assert.deepEqual(seenSchema.parse(sums), sums);
  assert.ok(!seenSchema.safeParse({ ...sums, names: 'a, b' }).success);
});

for (const version of ['24', '26']) {
  it(`puts into the digest only what Node ${version} marks as passed or failed`, () => {
    const seen = read(recorded(`${version}-signs`));
    // Not the todo that passes, also with a reason of its own, and not the
    // failure that was expected: each has a remark behind its time.
    assert.equal(
      seen?.names,
      digestOf([
        'suite all skipped',
        'parent',
        'expected failure that passes',
        'name # TODO in it',
        'plain',
        'hooked / e',
        'hooked',
      ])
    );
    assert.deepEqual(
      seen?.tests.map(test => [test.name, Boolean(test.shared)]).toSorted(),
      [
        ['expected failure that passes', true],
        ['parent', false],
      ]
    );
  });
}

it('gives no digest if one name is not certain', () => {
  const sure = '✔ a (1ms)';
  assert.ok(digestIn([sure]));
  for (const [odd, ...more] of [
    // Several lines: the time comes with the last one.
    ['✔ b', 'c (1ms)'],
    ['✔ b (1ms)', ' (0.1ms)'],
    // No time at all.
    ['✔ b'],
    // Printed without a line end, in front of the line of the next test.
    ['✔ ready✔ pays (1ms)'],
    [`✔ ${'long '.repeat(121)}(1ms)`],
  ]) {
    const text = output([sure, odd]).replace(odd, [odd, ...more].join('\n'));
    const seen = read(text, 0);
    assert.ok(seen, odd);
    assert.equal(seen.names, undefined, odd);
  }
  const skipped = ['﹣ b', 'c (1ms) # SKIP'];
  const text = output([sure, skipped[0]], { skipped: 1 }).replace(
    skipped[0],
    skipped.join('\n')
  );
  assert.equal(read(text, 0)?.names, undefined, 'also of a skipped one');
});

/** @param {number} count - Tests
 * @param {number} [length] - Characters before the number of each name
 * @returns {string[]} Their result lines */
const many = (count, length = 0) =>
  Array.from({ length: count }, (_, n) => `✔ ${'x'.repeat(length)}${n} (1ms)`);

it('gives no digest for more names than it can sort in time', () => {
  assert.ok(digestIn(many(50_000)));
  assert.equal(digestIn(many(50_001)), undefined, 'names');
  assert.equal(digestIn(many(8000, 560)), undefined, 'characters');
});

it('marks a failed test whose name says too little about another run', () => {
  const fails = '✖ works (1ms)';
  /** @param {string[]} lines
   * @param {{skipped?:number}} [more]
   * @returns {boolean|undefined} */
  const shared = (lines, more) =>
    read(output(lines, { ...more, fail: [fails] }))?.tests[0].shared;
  assert.equal(shared([fails, '✔ other (1ms)']), undefined);
  assert.equal(shared([fails, '✔ works (2ms)']), true);
  assert.equal(shared([fails, '﹣ works (2ms) # SKIP'], { skipped: 1 }), true);
  // A skipped suite does not say which tests it has.
  const tree = [
    '▶ cart',
    '  ✖ works (1ms)',
    '✖ cart (2ms)',
    '﹣ cart (0ms) # SKIP',
  ];
  const text = output([tree[1], tree[3]], {
    fail: ['✖ works (1ms)'],
    skipped: 1,
  })
    .replace([tree[1], tree[3]].join('\n'), tree.join('\n'))
    .replace('ℹ suites 0', 'ℹ suites 1');
  assert.equal(read(text)?.tests[0].shared, true);
  const whole = read(text.replace('﹣ cart (0ms)', '﹣ mail (0ms)'));
  assert.equal(whole?.tests[0].shared, undefined);
});
