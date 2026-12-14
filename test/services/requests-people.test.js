import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";

import { createTestServices } from "../helpers/services.js";

/** @type {Awaited<ReturnType<typeof createTestServices>>} */
let t;
beforeEach(async () => {
  t = await createTestServices();
});
afterEach(() => t.cleanup());

describe("requests service", () => {
  it("posts, replies, closes and finds requests by who asked", async () => {
    const posted = await t.services.requests.post({
      text: "Please deploy the docs\nwith the new theme",
      source: "chat",
      channelId: "wa",
      chatKind: "dm",
      chatId: "+351",
      personId: "pe_1",
      fromLabel: "Ana",
      priority: 5,
    });
    assert.equal(posted.title, "Please deploy the docs");
    assert.equal(posted.status, "open");
    assert.deepEqual(posted.replies, []);
    const agent = await t.services.requests.post({
      text: "need a key",
      source: "mcp",
      fromLabel: "agent",
      sessionId: "s1",
    });

    const open = await t.services.requests.listOpen();
    assert.deepEqual(
      open.map((item) => item.id),
      [posted.id, agent.id],
    );

    t.clock.advance(1000);
    const reply = await t.services.requests.reply(posted.id, "on it", { by: "orchestrator" });
    assert.equal(reply.deliveredAt, null);
    const [replied] = t.eventsOf("request.replied");
    assert.deepEqual(
      { channelId: replied?.data.channelId, chatKind: replied?.data.chatKind, chatId: replied?.data.chatId },
      { channelId: "wa", chatKind: "dm", chatId: "+351" },
    );
    const undelivered = await t.services.requests.undeliveredReplies();
    assert.equal(undelivered.length, 1);
    assert.equal(undelivered[0]?.chatId, "+351");
    await t.services.requests.markDelivered(reply.id);
    const delivered = await t.services.requests.undeliveredReplies();
    assert.equal(delivered.length, 0);

    await t.services.requests.reply(posted.id, "done", { by: "orchestrator", close: true });
    const closed = await t.services.requests.get(posted.id);
    assert.equal(closed.status, "closed");
    assert.deepEqual(
      closed.replies?.map((item) => item.text),
      ["on it", "done"],
    );
    assert.equal(t.eventsOf("request.closed").length, 1);
    await assert.rejects(t.services.requests.close(posted.id, { by: "x" }), { code: "E_CONFLICT" });

    const mine = await t.services.requests.mine({ sessionId: "s1" });
    assert.deepEqual(
      mine.map((item) => item.id),
      [agent.id],
    );
    await assert.rejects(t.services.requests.mine({}), { code: "E_INVALID" });
    const count = await t.services.requests.countOpen();
    assert.equal(count, 1);
  });

  it("lists open requests nobody answered for a while", async () => {
    const old = await t.services.requests.post({ text: "old", source: "web", fromLabel: "a" });
    t.clock.advance(10 * 60_000);
    await t.services.requests.post({ text: "new", source: "web", fromLabel: "a" });
    const answered = await t.services.requests.post({ text: "answered", source: "web", fromLabel: "a" });
    t.clock.advance(1000);
    await t.services.requests.reply(answered.id, "ok", { by: "o" });
    const stale = await t.services.requests.unanswered(5 * 60_000);
    assert.deepEqual(
      stale.map((item) => item.id),
      [old.id],
    );
  });
});

describe("people service", () => {
  it("creates people with roles and unique identities", async () => {
    const ana = await t.services.people.create({
      name: "Ana",
      roles: ["owner"],
      identities: { whatsapp: ["+351", "+351"] },
    });
    assert.deepEqual(ana.identities, { whatsapp: ["+351"] });
    await assert.rejects(t.services.people.create({ name: "Ana" }), { code: "E_CONFLICT" });
    await assert.rejects(t.services.people.create({ name: "Bob", identities: { whatsapp: ["+351"] } }), {
      code: "E_CONFLICT",
    });
    await assert.rejects(t.services.people.create({ name: "Eve", roles: [/** @type {any} */ ("root")] }), {
      code: "E_INVALID",
    });
    const bob = await t.services.people.create({ name: "Bob" });
    assert.deepEqual(bob.roles, ["member"]);
    const found = await t.services.people.findByIdentity("whatsapp", "+351");
    assert.equal(found?.id, ana.id);
    const approvers = await t.services.people.withRoles(["owner", "approver"]);
    assert.deepEqual(
      approvers.map((person) => person.name),
      ["Ana"],
    );
    const renamed = await t.services.people.update("Bob", { name: "Robert", preferDm: true });
    assert.equal(renamed.preferDm, true);
    await t.services.people.remove("Robert");
    const people = await t.services.people.list();
    assert.equal(people.length, 1);
  });

  it("links identities with one-time codes", async () => {
    const ana = await t.services.people.create({ name: "Ana" });
    const { code, expiresAt } = await t.services.people.createLinkCode(ana.id);
    assert.match(code, /^[A-Z2-9]{8}$/);
    assert.equal(expiresAt, t.clock.now() + 15 * 60_000);
    const linked = await t.services.people.redeemLinkCode(code.toLowerCase(), "telegram", "42");
    assert.deepEqual(linked?.identities, { telegram: ["42"] });
    const reused = await t.services.people.redeemLinkCode(code, "telegram", "43");
    assert.equal(reused, null);
    const expiring = await t.services.people.createLinkCode(ana.id, { ttlMs: 1000 });
    t.clock.advance(1001);
    const expired = await t.services.people.redeemLinkCode(expiring.code, "slack", "U1");
    assert.equal(expired, null);
    const unlinked = await t.services.people.unlink(ana.id, "telegram", "42");
    assert.deepEqual(unlinked.identities, {});
  });
});
