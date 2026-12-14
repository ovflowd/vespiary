import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";

import { TOKEN_BINDINGS } from "../../src/services/tokens.js";
import { createTestServices } from "../helpers/services.js";

/** @type {Awaited<ReturnType<typeof createTestServices>>} */
let t;
beforeEach(async () => {
  t = await createTestServices();
});
afterEach(() => t.cleanup());

describe("secrets service", () => {
  it("stores ciphertext and only ever returns metadata with a fingerprint", async () => {
    const created = await t.services.secrets.create({ kind: "test", label: "one", value: "p@ssw0rd" });
    assert.deepEqual(Object.keys(created).toSorted(), [
      "createdAt",
      "fingerprint",
      "id",
      "kind",
      "label",
      "ref",
      "set",
      "updatedAt",
    ]);
    assert.equal(created.set, true);
    assert.match(created.fingerprint, /^[0-9a-f]{8}$/);
    const listed = await t.services.secrets.list();
    const fetched = await t.services.secrets.get(created.id);
    assert.equal(JSON.stringify([listed, fetched]).includes("p@ssw0rd"), false);
    const row = await t.store.get("SELECT * FROM secrets WHERE id = ?", [created.id]);
    assert.equal(Buffer.from(row?.ciphertext).toString().includes("p@ssw0rd"), false);
    const revealed = await t.services.secrets.reveal(created.id);
    assert.equal(revealed, "p@ssw0rd");
  });

  it("rotates in place and resolves refs", async () => {
    const created = await t.services.secrets.create({ value: "a" });
    const rotated = await t.services.secrets.update(created.id, "b");
    assert.equal(rotated.ref, created.ref);
    assert.notEqual(rotated.fingerprint, created.fingerprint);
    const value = await t.services.secrets.resolve(created.ref);
    assert.equal(value, "b");
    const none = await t.services.secrets.resolve(null);
    assert.equal(none, null);
    await assert.rejects(t.services.secrets.resolve("plain"), { code: "E_INVALID" });
    const ref = await t.services.secrets.toRef(created.ref);
    assert.equal(ref, created.ref);
    await t.services.secrets.remove(created.id);
    await assert.rejects(t.services.secrets.get(created.id), { code: "E_NOT_FOUND" });
  });

  it("refuses a ciphertext moved to another row", async () => {
    const a = await t.services.secrets.create({ value: "alpha" });
    const b = await t.services.secrets.create({ value: "beta" });
    const rowA = await t.store.get("SELECT * FROM secrets WHERE id = ?", [a.id]);
    await t.store.run("UPDATE secrets SET nonce = ?, ciphertext = ?, tag = ? WHERE id = ?", [
      rowA?.nonce,
      rowA?.ciphertext,
      rowA?.tag,
      b.id,
    ]);
    await assert.rejects(t.services.secrets.reveal(b.id), { code: "E_INTERNAL" });
  });
});

describe("tokens service", () => {
  it("creates a token shown once and verifies it by digest", async () => {
    const created = await t.services.tokens.create({ label: "ci", role: "observer" });
    assert.match(created.token, /^vsp_t_[0-9a-z]+_[A-Za-z0-9_-]{43}$/);
    const row = await t.store.get("SELECT token_hash FROM api_tokens WHERE id = ?", [created.id]);
    assert.equal(String(row?.token_hash).length, 64);
    assert.equal(created.token.includes(String(row?.token_hash)), false);
    const verified = await t.services.tokens.verify(created.token);
    assert.deepEqual(verified, { id: created.id, role: "observer", label: "ci", scope: null });
    const listed = await t.services.tokens.list();
    assert.equal(JSON.stringify(listed).includes(created.token.split("_").at(-1) ?? ""), false);
  });

  it("rejects tampered, unknown, revoked and expired tokens", async () => {
    const created = await t.services.tokens.create({ label: "x", role: "agent", ttl: 60_000, scope: "job:j_1" });
    const tampered = `${created.token.slice(0, -1)}${created.token.endsWith("A") ? "B" : "A"}`;
    const results = [];
    for (const token of [tampered, "vsp_t_unknown_aaaaaaaaaaaaaaaaaaaaaaaa", "garbage", ""]) {
      const result = await t.services.tokens.verify(token);
      results.push(result);
    }
    assert.deepEqual(results, [null, null, null, null]);
    const scoped = await t.services.tokens.verify(created.token);
    assert.equal(scoped?.scope, "job:j_1");
    t.clock.advance(60_001);
    const expired = await t.services.tokens.verify(created.token);
    assert.equal(expired, null);

    const other = await t.services.tokens.create({ label: "y", role: "admin" });
    await t.services.tokens.revoke(other.id);
    const revoked = await t.services.tokens.verify(other.token);
    assert.equal(revoked, null);
    const active = await t.services.tokens.list();
    assert.equal(active.length, 1);
    const all = await t.services.tokens.list({ includeRevoked: true });
    assert.equal(all.length, 2);
    await assert.rejects(t.services.tokens.create({ label: "z", role: /** @type {any} */ ("root") }), {
      code: "E_INVALID",
    });
  });

  it("revokes by scope and records last use", async () => {
    const job = await t.services.tokens.create({ label: "job", role: "agent", scope: "job:j_9" });
    await t.services.tokens.verify(job.token);
    const used = await t.services.tokens.get(job.id);
    assert.equal(used.lastUsedAt, t.clock.now());
    const count = await t.services.tokens.revokeScope("job:j_9");
    assert.equal(count, 1);
    const pruned = await t.services.tokens.prune();
    assert.equal(pruned, 1);
  });

  it("drops a node token's cluster binding when the token is pruned", async () => {
    const gone = await t.services.tokens.create({ label: "old node", role: "node" });
    const kept = await t.services.tokens.create({ label: "node", role: "node" });
    await t.services.kv.set(TOKEN_BINDINGS, gone.id, "n_old1");
    await t.services.kv.set(TOKEN_BINDINGS, kept.id, "n_live1");
    await t.services.tokens.revoke(gone.id);
    await t.services.tokens.prune();
    const dropped = await t.services.kv.get(TOKEN_BINDINGS, gone.id);
    assert.equal(dropped, undefined);
    const live = await t.services.kv.get(TOKEN_BINDINGS, kept.id);
    assert.equal(live, "n_live1");
  });
});
