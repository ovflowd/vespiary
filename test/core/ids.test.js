import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { newApprovalRef, newId, normalizeApprovalRef, randomToken } from "../../src/core/ids.js";

describe("ids", () => {
  it("prefixes ids and sorts them by time", () => {
    const earlier = newId("j", Date.UTC(2026, 0, 1));
    const later = newId("j", Date.UTC(2026, 0, 2));
    assert.match(earlier, /^j_[0-9a-z]{22}$/);
    assert.ok(earlier < later);
    assert.ok(newId("a", 1000) < newId("a", 1001));
  });

  it("generates distinct, increasing ids within the same millisecond", () => {
    const ids = Array.from({ length: 500 }, () => newId("r", 5));
    assert.equal(new Set(ids).size, 500);
    assert.deepEqual(ids.toSorted(), ids);
  });

  it("makes short approval refs without ambiguous characters", () => {
    for (let i = 0; i < 200; i++) {
      const ref = newApprovalRef();
      assert.match(ref, /^[A-HJKMNP-TV-Z2-9]{4}$/);
    }
    assert.equal(newApprovalRef(6).length, 6);
    assert.equal(normalizeApprovalRef(" k7q2 "), "K7Q2");
  });

  it("makes url-safe random tokens", () => {
    assert.match(randomToken(), /^[A-Za-z0-9_-]{43}$/);
  });
});
