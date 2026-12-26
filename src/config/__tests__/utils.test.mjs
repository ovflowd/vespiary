import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { sameJson } from '#core/same-json.mjs';

describe('sameJson', () => {
  it('ignores key order', () => {
    assert.equal(sameJson({ a: 2, b: 1 }, JSON.parse('{"b":1,"a":2}')), true);
  });

  it('ignores members JSON leaves out', () => {
    assert.equal(sameJson({ a: 1, b: undefined }, { a: 1 }), true);
  });

  it('tells a missing value from null', () => {
    assert.equal(sameJson(undefined, null), false);
    assert.equal(sameJson(undefined, undefined), true);
  });

  it('compares nested values', () => {
    assert.equal(sameJson([{ a: [1, 2] }], [{ a: [1, 2] }]), true);
    assert.equal(sameJson([{ a: [1, 2] }], [{ a: [2, 1] }]), false);
  });
});
