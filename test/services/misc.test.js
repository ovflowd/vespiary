import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { afterEach, beforeEach, describe, it } from "node:test";
import { setTimeout } from "node:timers/promises";

import { createTransactor } from "../../src/services/shared.js";
import { SESSION_MAX_AGE_MS } from "../../src/services/web-sessions.js";
import { createProject, createTestServices } from "../helpers/services.js";
import { DRIVERS } from "../helpers/stores.js";

const DAY = 86_400_000;

for (const driver of DRIVERS) {
  describe(`supporting services (${driver})`, () => {
    /** @type {Awaited<ReturnType<typeof createTestServices>>} */
    let t;
    beforeEach(async () => {
      t = await createTestServices({ driver });
    });
    afterEach(() => t.cleanup());

    it("board: publishes the orchestrator status text", async () => {
      const empty = await t.services.board.get();
      assert.deepEqual(empty, { text: "", updatedAt: null, updatedBy: null });
      await t.services.board.set("working on #12", { by: "orch" });
      const board = await t.services.board.set("working on #13", { by: "orch" });
      assert.equal(board.text, "working on #13");
      const read = await t.services.board.get();
      assert.deepEqual(read, board);
      assert.equal(t.eventsOf("board.updated").length, 2);
    });

    it("usage: records and summarizes by provider, model and UTC day", async () => {
      const day0 = Date.UTC(2026, 5, 1, 23, 0);
      await t.services.usage.record({
        provider: "codex",
        model: "m1",
        role: "swarm",
        inputTokens: 100,
        outputTokens: 10,
        costUsd: 0.5,
        at: day0,
      });
      await t.services.usage.record({
        provider: "codex",
        model: "m2",
        role: "swarm",
        inputTokens: 50,
        at: day0 + 2 * 3_600_000,
      });
      await t.services.usage.record({
        provider: "claude",
        model: "m1",
        role: "orchestrator",
        outputTokens: 7,
        jobId: "j_1",
        at: day0 + DAY,
      });
      const byProvider = await t.services.usage.summary({ by: "provider" });
      assert.deepEqual(
        byProvider.map((row) => [row.key, row.inputTokens, row.outputTokens, row.records]),
        [
          ["claude", 0, 7, 1],
          ["codex", 150, 10, 2],
        ],
      );
      const byDay = await t.services.usage.summary({ by: "day" });
      assert.deepEqual(
        byDay.map((row) => [row.key, row.records]),
        [
          ["2026-06-01", 1],
          ["2026-06-02", 2],
        ],
      );
      const totals = await t.services.usage.totals({ since: day0 + 1 });
      assert.equal(totals.records, 2);
      assert.equal(totals.costUsd, 0);
      const job = await t.services.usage.totals({ jobId: "j_1" });
      assert.equal(job.outputTokens, 7);
      const byNode = await t.services.usage.summary({ by: "node" });
      assert.equal(byNode[0]?.key, t.nodeId);
      await assert.rejects(t.services.usage.summary({ by: /** @type {any} */ ("color") }), { code: "E_INVALID" });
      await assert.rejects(t.services.usage.record({ provider: "x", role: "swarm", inputTokens: -1 }), {
        code: "E_INVALID",
      });
    });

    it("usage: a record replayed with the same key counts once", async () => {
      const record = {
        key: "j_1:attempt-1:0",
        provider: "codex",
        role: /** @type {const} */ ("swarm"),
        inputTokens: 9,
      };
      const first = await t.services.usage.record(record);
      const again = await t.services.usage.record(record);
      assert.equal(again, first);
      const totals = await t.services.usage.totals({});
      assert.deepEqual([totals.records, totals.inputTokens], [1, 9]);
      await assert.rejects(t.services.usage.record({ ...record, key: "no spaces" }), { code: "E_INVALID" });
    });

    it("samples: records, lists the most recent window oldest first and prunes", async () => {
      for (let i = 0; i < 5; i++) {
        await t.services.samples.record({
          subjectKind: "job",
          subjectId: "j_1",
          at: 1000 + i,
          cpuPct: i,
          rssBytes: 1024,
        });
      }
      const recent = await t.services.samples.list({ subjectKind: "job", subjectId: "j_1", limit: 3 });
      assert.deepEqual(
        recent.map((sample) => sample.cpuPct),
        [2, 3, 4],
      );
      const pruned = await t.services.samples.prune(1003);
      assert.equal(pruned, 3);
    });

    it("nodes: registers, heartbeats, drains and removes", async () => {
      const node = await t.services.nodes.register({
        id: "n1",
        name: "box",
        role: "member",
        labels: ["gpu"],
        version: "1",
      });
      assert.equal(node.draining, false);
      await t.services.nodes.register({ id: "n1", name: "box", role: "member", version: "2" });
      assert.equal(t.eventsOf("node.joined").length, 1);
      t.clock.advance(5000);
      await t.services.nodes.heartbeat("n1", { stats: { cpu: 3 } });
      const seen = await t.services.nodes.get("n1");
      assert.equal(seen.lastSeenAt, t.clock.now());
      assert.deepEqual(seen.stats, { cpu: 3 });
      assert.equal(seen.version, "2");
      const drained = await t.services.nodes.setDraining("n1", true, { by: "admin" });
      assert.equal(drained.draining, true);
      const project = await createProject(t.services);
      await t.services.queue.enqueue({ project: project.id, title: "x", prompt: "y" }, { by: "a" });
      await t.services.nodes.setDraining("n1", false, { by: "admin" });
      await t.services.queue.lease({ nodeId: "n1" });
      await assert.rejects(t.services.nodes.remove("n1", { by: "admin" }), { code: "E_CONFLICT" });
      await assert.rejects(t.services.nodes.heartbeat("n_missing"), { code: "E_NOT_FOUND" });
    });

    it("audit: records redacted data, newest first", async () => {
      await t.services.audit.record({
        actor: "cli",
        via: "socket",
        action: "account.create",
        target: "ac_1",
        data: { secret: "x", label: "l" },
      });
      await t.services.audit.record({ actor: "cli", via: "socket", action: "token.create", target: "t_1" });
      const entries = await t.services.audit.list();
      assert.deepEqual(
        entries.map((entry) => entry.action),
        ["token.create", "account.create"],
      );
      assert.deepEqual(entries[1]?.data, { secret: "[redacted]", label: "l" });
      const filtered = await t.services.audit.list({ action: "token.create" });
      assert.equal(filtered.length, 1);
    });

    it("kv: stores plain and sealed JSON", async () => {
      await t.services.kv.set("wa", "creds", { me: "x" }, { encrypt: true });
      await t.services.kv.set("wa", "plain", [1, 2]);
      const row = await t.store.get("SELECT value FROM kv WHERE namespace = ? AND key = ?", ["wa", "creds"]);
      assert.match(String(row?.value), /^sealed:v1\./);
      const creds = await t.services.kv.get("wa", "creds");
      assert.deepEqual(creds, { me: "x" });
      const plain = await t.services.kv.get("wa", "plain");
      assert.deepEqual(plain, [1, 2]);
      await t.services.kv.set("wa", "plain", "replaced");
      const keys = await t.services.kv.keys("wa");
      assert.deepEqual(keys, ["creds", "plain"]);
      const deleted = await t.services.kv.delete("wa", "creds");
      assert.equal(deleted, true);
      const missing = await t.services.kv.get("wa", "creds");
      assert.equal(missing, undefined);
      const cleared = await t.services.kv.clear("wa");
      assert.equal(cleared, 1);
    });

    it("kv: prunes the entries of a namespace not written since a time", async () => {
      await t.services.kv.set("map", "old", 1);
      await t.services.kv.set("other", "old", 1);
      t.clock.advance(1000);
      const cutoff = t.clock.now();
      await t.services.kv.set("map", "new", 2);
      const pruned = await t.services.kv.prune("map", cutoff);
      assert.equal(pruned, 1);
      const left = await t.services.kv.keys("map");
      assert.deepEqual(left, ["new"]);
      const untouched = await t.services.kv.keys("other");
      assert.deepEqual(untouched, ["old"]);
    });

    it("leases: acquire, renew, contend, take over after expiry with a new epoch", async () => {
      const first = await t.services.leases.acquire("leader", "n1", 20_000);
      assert.deepEqual(first, {
        acquired: true,
        lease: { name: "leader", holder: "n1", epoch: 1, expiresAt: t.clock.now() + 20_000 },
      });
      const contended = await t.services.leases.acquire("leader", "n2", 20_000);
      assert.equal(contended.acquired, false);
      assert.equal(contended.lease?.holder, "n1");
      t.clock.advance(5000);
      const renewed = await t.services.leases.renew("leader", "n1", 1, 20_000);
      assert.equal(renewed, true);
      t.clock.advance(20_001);
      const lost = await t.services.leases.renew("leader", "n1", 1, 20_000);
      assert.equal(lost, false);
      const takeover = await t.services.leases.acquire("leader", "n2", 20_000);
      assert.equal(takeover.acquired, true);
      assert.equal(takeover.lease?.epoch, 2);
      const stale = await t.services.leases.renew("leader", "n1", 1, 20_000);
      assert.equal(stale, false);
      const released = await t.services.leases.release("leader", "n2", 2);
      assert.equal(released, true);
      const again = await t.services.leases.acquire("leader", "n1", 20_000);
      assert.equal(again.lease?.epoch, 3);
    });

    it("eventsLog: appends, filters by type and prefix, pages and prunes", async () => {
      await t.services.eventsLog.append("orchestrator.state", { data: { state: "idle" } });
      await t.services.eventsLog.append("alert", { data: { level: "warn", kind: "disk", text: "low" } });
      await t.services.eventsLog.append("orchestrator.state", {
        subject: { kind: "node", id: "n_test" },
        data: { state: "working" },
      });
      const latest = await t.services.eventsLog.latest("orchestrator.state");
      assert.deepEqual(latest?.data, { state: "working" });
      const prefixed = await t.services.eventsLog.list({ types: ["orchestrator."] });
      assert.equal(prefixed.length, 2);
      const exact = await t.services.eventsLog.list({ types: ["alert"] });
      assert.equal(exact.length, 1);
      const after = await t.services.eventsLog.list({ after: prefixed[0]?.id, limit: 1 });
      assert.equal(after[0]?.type, "alert");
      const recent = await t.services.eventsLog.recent({ limit: 2 });
      assert.deepEqual(
        recent.map((event) => event.type),
        ["orchestrator.state", "alert"],
      );
      const max = await t.services.eventsLog.maxId();
      assert.equal(max, prefixed[1]?.id);
      t.clock.advance(10);
      const pruned = await t.services.eventsLog.prune(t.clock.now());
      assert.equal(pruned, 3);
      assert.equal(t.recorded.length, 3);
    });

    it("eventsLog: tails rows written by other nodes onto the local bus", async () => {
      const stop = t.services.eventsLog.startRemoteTail({ intervalMs: 10 });
      await setTimeout(30);
      await t.store.run("INSERT INTO events (at, type, node_id, data) VALUES (?, ?, ?, ?)", [
        1,
        "alert",
        "n_other",
        '{"text":"hi"}',
      ]);
      await t.services.eventsLog.append("alert", { data: { text: "local" } });
      const remote = await t.events.waitFor("alert", (event) => Boolean(event.remote), 2000);
      stop();
      assert.equal(remote?.nodeId, "n_other");
      assert.deepEqual(remote?.data, { text: "hi" });
      assert.equal(t.recorded.filter((event) => event.remote).length, 1);
    });

    it(
      "eventsLog: an event committed late still lands after every id a reader has paged past",
      {
        skip: driver === "sqlite" && "sqlite runs one transaction at a time",
      },
      async () => {
        const tx = createTransactor({ store: t.store, events: t.events, nodeId: "n_slow", clock: t.clock });
        const held = Promise.withResolvers();
        const appended = Promise.withResolvers();
        const slow = tx.run(async () => {
          await tx.append("alert", null, { text: "slow" });
          appended.resolve(undefined);
          await held.promise;
        });
        await appended.promise;
        await t.services.eventsLog.append("alert", { data: { text: "fast" } });
        const seen = await t.services.eventsLog.list();
        held.resolve(undefined);
        await slow;
        const later = await t.services.eventsLog.list({ after: seen.at(-1)?.id });
        assert.deepEqual(
          [...seen, ...later].map((event) => event.data.text),
          ["fast", "slow"],
        );
      },
    );

    it(
      "eventsLog: a commit that is slow to finish does not let a later event overtake it",
      {
        skip: driver === "sqlite" && "sqlite runs one transaction at a time",
      },
      async () => {
        const inserted = Promise.withResolvers();
        const commit = Promise.withResolvers();
        /** @type {typeof t.store} */
        const slowCommits = {
          ...t.store,
          tx: (fn, options) =>
            t.store.tx(async (db) => {
              const value = await fn(db);
              inserted.resolve(undefined);
              await commit.promise;
              return value;
            }, options),
        };
        const tx = createTransactor({ store: slowCommits, events: t.events, nodeId: "n_slow", clock: t.clock });
        const slow = tx.run(() => tx.append("alert", null, { text: "slow" }));
        await inserted.promise;
        const fast = t.services.eventsLog.append("alert", { data: { text: "fast" } });
        await Promise.race([fast, setTimeout(200)]);
        const seen = await t.services.eventsLog.list();
        commit.resolve(undefined);
        await slow;
        await fast;
        const later = await t.services.eventsLog.list({ after: seen.at(-1)?.id });
        assert.deepEqual(
          [...seen, ...later].map((event) => event.data.text),
          ["slow", "fast"],
        );
      },
    );

    it("jobs: reads files, records progress and acks finished jobs", async () => {
      const project = await createProject(t.services);
      const job = await t.services.queue.enqueue({ project: project.name, title: "a", prompt: "p" }, { by: "a" });
      const files = t.services.jobs.files(job.id);
      await mkdir(files.dir, { recursive: true });
      await writeFile(files.output, '{"type":"text"}\n{"type":"usage"}\n');
      await writeFile(files.stderr, "warn\n");
      await writeFile(files.result, "# Done\n");
      const output = await t.services.jobs.readOutput(job.id, { tail: 1 });
      assert.equal(output.text, '{"type":"usage"}\n');
      const log = await t.services.jobs.readLog(job.id);
      assert.equal(log.text, "warn\n");
      const result = await t.services.jobs.readResult(job.id);
      assert.equal(result, "# Done\n");
      await assert.rejects(t.services.jobs.readResult("j_missing"), { code: "E_NOT_FOUND" });

      await t.services.jobs.progress(job.id, "  step 1\n of 3 ", { by: "agent" });
      const [progress] = t.eventsOf("job.progress");
      assert.equal(progress?.data.text, "step 1 of 3");

      const leased = await t.services.queue.lease({ nodeId: "n1" });
      await t.services.queue.complete(job.id, String(leased?.leaseToken), {});
      const unacked = await t.services.jobs.unacked();
      assert.deepEqual(
        unacked.map((item) => item.id),
        [job.id],
      );
      const acked = await t.services.jobs.ack([job.id, job.id], { by: "orch" });
      assert.deepEqual(acked, { acked: [job.id] });
      const none = await t.services.jobs.unacked();
      assert.equal(none.length, 0);
      const counts = await t.services.jobs.counts();
      assert.equal(counts.succeeded, 1);
      assert.equal(counts.queued, 0);
      const listed = await t.services.jobs.list({ state: "succeeded", project: project.name });
      assert.equal(listed.length, 1);
    });

    it("webSessions: hashed sessions with sliding expiry, setup code, invites and credentials", async () => {
      const credential = await t.services.webSessions.addCredential({
        id: "cred-1",
        userLabel: "laptop",
        publicKey: new Uint8Array([1, 2, 3]),
        transports: ["internal"],
      });
      assert.deepEqual([...credential.publicKey], [1, 2, 3]);
      const { sessionId, expiresAt } = await t.services.webSessions.create({
        credentialId: "cred-1",
        ttlMs: 10 * 60_000,
      });
      const stored = await t.store.get("SELECT id_hash FROM web_sessions");
      assert.notEqual(stored?.id_hash, sessionId);
      assert.equal(expiresAt, t.clock.now() + 10 * 60_000);

      t.clock.advance(5 * 60_000);
      const session = await t.services.webSessions.verify(sessionId, { ttlMs: 10 * 60_000 });
      assert.equal(session?.userLabel, "laptop");
      assert.equal(session?.expiresAt, t.clock.now() + 10 * 60_000);
      t.clock.advance(9 * 60_000);
      const slid = await t.services.webSessions.verify(sessionId, { ttlMs: 10 * 60_000 });
      assert.ok(slid);
      t.clock.advance(11 * 60_000);
      const expired = await t.services.webSessions.verify(sessionId, { ttlMs: 10 * 60_000 });
      assert.equal(expired, null);

      const other = await t.services.webSessions.create({ credentialId: "cred-1", ttlMs: 60_000 });
      const sessions = await t.services.webSessions.list();
      assert.equal(sessions.length, 1);
      await t.services.webSessions.removeCredential("cred-1");
      const gone = await t.services.webSessions.verify(other.sessionId, { ttlMs: 60_000 });
      assert.equal(gone, null);

      const initial = await t.services.webSessions.setupState();
      assert.deepEqual(initial, { completed: false, codeActive: false, codeExpiresAt: null });
      const setup = await t.services.webSessions.createSetupCode();
      assert.match(String(setup?.code), /^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
      const wrong = await t.services.webSessions.verifySetupCode("AAAA-AAAA");
      assert.equal(wrong, false);
      const right = await t.services.webSessions.verifySetupCode(String(setup?.code).toLowerCase().replace("-", ""));
      assert.equal(right, true);
      await t.services.webSessions.completeSetup();
      const done = await t.services.webSessions.verifySetupCode(String(setup?.code));
      assert.equal(done, false);
      const noMore = await t.services.webSessions.createSetupCode();
      assert.equal(noMore, null);

      const invite = await t.services.webSessions.createInvite({ label: "phone", ttlMs: 1000 });
      const checked = await t.services.webSessions.checkInvite(invite.code);
      assert.equal(checked?.label, "phone");
      const consumed = await t.services.webSessions.consumeInvite(invite.code);
      assert.deepEqual(consumed, { label: "phone" });
      const twice = await t.services.webSessions.consumeInvite(invite.code);
      assert.equal(twice, null);
    });

    it("webSessions: a session in constant use still ends at its maximum age", async () => {
      const day = 86_400_000;
      const { sessionId } = await t.services.webSessions.create({ credentialId: null, ttlMs: 7 * day });
      for (let elapsed = 0; elapsed < 29; elapsed++) {
        t.clock.advance(day);
        const alive = await t.services.webSessions.verify(sessionId, { ttlMs: 7 * day });
        assert.ok(alive, `day ${elapsed + 1}`);
        assert.ok(alive.expiresAt <= alive.createdAt + SESSION_MAX_AGE_MS);
      }
      t.clock.advance(day);
      const ended = await t.services.webSessions.verify(sessionId, { ttlMs: 7 * day });
      assert.equal(ended, null);
    });

    it("one-time invites and link codes work once even when redeemed concurrently", async () => {
      const ana = await t.services.people.create({ name: "Ana" });
      for (let round = 0; round < 10; round++) {
        const invite = await t.services.webSessions.createInvite({ label: `phone-${round}` });
        const consumed = await Promise.all([
          t.services.webSessions.consumeInvite(invite.code),
          t.services.webSessions.consumeInvite(invite.code),
        ]);
        assert.equal(consumed.filter(Boolean).length, 1);
        const { code } = await t.services.people.createLinkCode(ana.id);
        const linked = await Promise.all([
          t.services.people.redeemLinkCode(code, "telegram", `a${round}`),
          t.services.people.redeemLinkCode(code, "telegram", `b${round}`),
        ]);
        assert.equal(linked.filter(Boolean).length, 1);
      }
      const person = await t.services.people.get(ana.id);
      assert.equal(person.identities.telegram?.length, 10);
    });

    it("people: concurrent identity changes to one person all survive", async () => {
      const bo = await t.services.people.create({ name: "Bo" });
      await Promise.all(
        Array.from({ length: 10 }, (_, index) => t.services.people.link(bo.id, "telegram", `t${index}`)),
      );
      const person = await t.services.people.get(bo.id);
      assert.equal(person.identities.telegram?.length, 10);
    });
  });
}
