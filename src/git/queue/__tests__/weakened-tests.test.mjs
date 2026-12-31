import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { mayHoldTests, weakensTests } from '../weakened-tests.mjs';

const TWO = "it('a', () => {});\nit('b', () => {});\n";

describe('Tests a CI repair takes away', () => {
  it('knows test files by folder and name, and Rust by any file', () => {
    for (const path of [
      'src/__tests__/sum.mjs',
      'test/sum.js',
      'tests/sum.py',
      'spec/models/a.rb',
      'web/a.spec.ts',
      'a.test.mjs',
      'pkg/sum_test.go',
      'app/test_sum.py',
      'src/SumTest.java',
      'src/lib.rs',
    ]) {
      assert.equal(mayHoldTests(path), true, path);
    }
    for (const path of ['src/sum.mjs', 'docs/testing.md', 'latest.py']) {
      assert.equal(mayHoldTests(path), false, path);
    }
  });

  it('counts a file that went or moved', () => {
    assert.equal(weakensTests('a.test.mjs', TWO, undefined), true);
    assert.equal(weakensTests('tests/data.json', '{}', undefined), true);
    assert.equal(
      weakensTests('src/a.rs', '#[test]\nfn a() {}', undefined),
      true
    );
    assert.equal(weakensTests('src/a.rs', 'fn a() {}', undefined), false);
  });

  for (const [what, path, before, after] of [
    ['a test removed', 'a.test.mjs', TWO, "it('a', () => {});\n"],
    [
      'a test commented out',
      'a.test.mjs',
      TWO,
      "it('a', () => {});\n// it('b', () => {});\n",
    ],
    ['.skip', 'a.test.mjs', TWO, TWO.replace("it('b'", "it.skip('b'")],
    ['.only', 'a.test.mjs', TWO, TWO.replace("it('b'", "it.only('b'")],
    ['.todo', 'a.test.mjs', TWO, TWO.replace("it('b'", "it.todo('b'")],
    [
      'a skip option',
      'a.test.mjs',
      TWO,
      TWO.replace("'b',", "'b', { skip: true },"),
    ],
    ['xit', 'a.spec.js', TWO, TWO.replace("it('b'", "xit('b'")],
    [
      't.Skip',
      'a_test.go',
      'func TestA(t *testing.T) {\n}',
      'func TestA(t *testing.T) {\n t.Skip("no")\n}',
    ],
    ['a renamed Go test', 'a_test.go', 'func TestA() {}', 'func testA() {}'],
    [
      '#[ignore]',
      'src/a.rs',
      '#[test]\nfn a() {}',
      '#[test]\n#[ignore]\nfn a() {}',
    ],
    [
      '@Disabled',
      'ATest.java',
      '@Test\nvoid a() {}',
      '@Disabled\n@Test\nvoid a() {}',
    ],
    [
      'pytest.mark.skip',
      'test_a.py',
      'def test_a():\n  pass',
      '@pytest.mark.skip\ndef test_a():\n  pass',
    ],
    ['a new skipped file', 'b.test.mjs', undefined, "it.skip('a', () => {});"],
    ['a block comment', 'a.test.mjs', TWO, `/*\n${TWO}*/\n`],
    ['test.fail', 'a.spec.ts', TWO, TWO.replace("it('b'", "test.fail('b'")],
    [
      'self.skipTest',
      'test_a.py',
      'def test_a(self):\n  pass',
      'def test_a(self):\n  self.skipTest("no")',
    ],
    [
      'a Go build tag',
      'a_test.go',
      'func TestA() {}',
      '//go:build never\nfunc TestA() {}',
    ],
    ['a removed RSpec example', 'a_spec.rb', "it 'adds' do\nend\n", ''],
    [
      'RSpec xit',
      'a_spec.rb',
      "it 'adds' do\nend\n",
      "it 'adds' do\nend\nxit 'x' do\nend\n",
    ],
    ['a removed PHPUnit test', 'ATest.php', 'function testAdds() {}', ''],
    ['a removed Swift test', 'ATests.swift', 'func testAdds() {}', ''],
  ]) {
    it(`sees ${what}`, () => {
      assert.equal(weakensTests(String(path), before, after), true);
    });
  }

  it('leaves a repair that keeps its tests', () => {
    const more = `${TWO}it('c', () => {});\n`;
    assert.equal(weakensTests('a.test.mjs', TWO, more), false);
    assert.equal(
      weakensTests('a.test.mjs', TWO, TWO.replace('{}', '{ x() }')),
      false
    );
    assert.equal(weakensTests('a.test.mjs', undefined, TWO), false);
    assert.equal(weakensTests('src/a.rs', 'fn a() {}', 'fn a() { 1 }'), false);
    const globs = "const globs = ['src/*'];\n";
    assert.equal(weakensTests('a.test.mjs', TWO, `${globs}${TWO}`), false);
    // A method called `test` or `skip` is neither.
    assert.equal(weakensTests('a.test.mjs', TWO, `${TWO}/x/.test(a);`), false);
  });
});
