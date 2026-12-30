import assert from 'node:assert/strict';
import { it } from 'node:test';

import { probeFiles, probesOf } from '../check-probe.mjs';

const seed = 'a'.repeat(64);

it('chooses only code, in an order the rule and commit decide', () => {
  const code = ['src/a.mjs', 'src/b.js', 'src/c.cjs', 'src/d.mjs'];
  const others = [
    'src/a.test.mjs',
    'src/__tests__/fixtures/a.mjs',
    'web/a.stories.mjs',
    'docs/a.md',
    'src/a.json',
  ];
  const first = probeFiles([...code, ...others], seed);
  const repeated = probeFiles([...others, ...code].toReversed(), seed);
  assert.deepEqual(first.toSorted(), code);
  assert.deepEqual(repeated, first);
  const orders = new Set(
    Array.from({ length: 20 }, (_, i) => probeFiles(code, `${i}`).join())
  );
  assert.ok(orders.size > 1);
});

for (const [before, after] of [
  ['if (a === b) {}', 'if (a !== b) {}'],
  ['if (a !== b) {}', 'if (a === b) {}'],
  ['return a && b;', 'return a || b;'],
  ['return a || b;', 'return a && b;'],
  ['while (i < n) {}', 'while (i <= n) {}'],
  ['while (i >= n) {}', 'while (i > n) {}'],
  ['list[i + 1]', 'list[i - 1]'],
  ['f(true)', 'f(false)'],
  ['const a = { b: false };', 'const a = { b: true };'],
]) {
  it(`changes ${before} to ${after}`, () => {
    const probes = probesOf('src/a.mjs', before, seed);
    assert.deepEqual(
      probes.map(({ source }) => source),
      [after]
    );
  });
}

for (const [what, source] of [
  ['line comments', '// a === b\n'],
  ['block comments', '/** a && b\n * is true */'],
  ['strings', `const a = 'b === c', d = "it's true";`],
  ['templates', 'const a = `b && c\ntrue`;'],
  ['regular expressions', 'const a = /b && c|true/;'],
  ['an arrow', 'const a = b => b;'],
  ['a key or member', 'const a = { true: b.false };'],
]) {
  it(`leaves ${what} alone`, () => {
    assert.deepEqual(probesOf('src/a.mjs', source, seed), []);
  });
}

it('changes one place per probe and names its line', () => {
  const source =
    "import './b.mjs';\n// true\nif (a === b) {\n  f(c && d);\n}\n";
  const probes = probesOf('src/a.mjs', source, seed);
  assert.deepEqual(probesOf('src/a.mjs', source, seed), probes);
  assert.deepEqual(
    probes.map(({ line, from, to }) => [line, from, to]).toSorted(),
    [
      [3, '===', '!=='],
      [4, '&&', '||'],
    ]
  );
  for (const probe of probes) {
    const changed = probe.source
      .split('\n')
      .filter((line, i) => line !== source.split('\n')[i]);
    assert.equal(changed.length, 1);
  }
});

/** @param {string} source - Module
 * @returns {string[]} The names of its places */
const places = source =>
  probesOf('src/a.mjs', source, seed)
    .toSorted((a, b) => a.line - b.line)
    .map(({ place }) => place);

it('knows a line again when others are inserted above it', () => {
  const line = '  f(c && d);\n';
  const [first, second] = places(line + line);
  assert.notEqual(first, second);
  assert.deepEqual(places(`// new\n\n${line}${line}`), [first, second]);
  assert.notDeepEqual(places('  g(c && d);\n'), [first]);
});
