import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { after, before, describe, test } from "node:test";

import { createModule as createAuthModule } from "../../src/api/auth/index.js";
import { VENDOR } from "../../src/api/routes/web.js";
import { createApiServer } from "../../src/api/server.js";
import { createModule as createClusterModule } from "../../src/cluster/index.js";
import { createDefaultModules } from "../../src/modules.js";
import { loadCluster } from "../../web/js/lib/node-stats.js";
import { startTestDaemon } from "../helpers/daemon.js";
import { apiCalls, webFiles } from "./sources.js";

/** @type {import('../helpers/daemon.js').TestDaemon} */
let daemon;

before(async () => {
  daemon = await startTestDaemon({ modules: [createAuthModule(), createClusterModule()] });
});

after(async () => {
  await daemon.stop();
});

describe("API paths used by the dashboard", () => {
  test("every call has a route with that method", async () => {
    // Routes of every module, mounted without starting any of them: nothing connects, spawns or samples.
    const server = await createApiServer({ ctx: daemon.daemon.ctx, modules: createDefaultModules() });
    try {
      /** @param {string} method @param {string} path */
      const routed = async (method, path) => {
        const response = await server.app.inject({ method: /** @type {any} */ (method), url: `/api/v1${path}` });
        const body = response.headers["content-type"]?.includes("json") ? response.json() : null;
        return !(response.statusCode === 404 && String(body?.error?.message ?? "").startsWith("no route for"));
      };
      const missingRoute = await routed("GET", "/no-such-thing");
      assert.equal(missingRoute, false, "the probe detects a missing route");
      const wrongMethod = await routed("DELETE", "/status");
      assert.equal(wrongMethod, false, "the probe distinguishes methods");

      const files = await webFiles();
      const { calls } = apiCalls(files);
      const missing = [];
      for (const call of calls) {
        const ok = await routed(call.method, call.path);
        if (!ok) missing.push(`${call.method} ${call.path} (${call.file}:${call.line})`);
      }
      assert.deepEqual(missing, [], "dashboard calls without a route");
    } finally {
      await server.app.close();
    }
  });
});

describe("dashboard serving", () => {
  test("GET / injects the import map and allows exactly its hash", async () => {
    const response = await daemon.httpFetch("/");
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type") ?? "", /text\/html/);
    const page = await response.text();
    const found = /<script type="importmap">([\s\S]*?)<\/script>/.exec(page);
    assert.ok(found, "import map is inlined");
    const map = JSON.parse(found[1]);
    for (const entry of VENDOR) {
      if (entry.specifier) assert.equal(map.imports[entry.specifier], entry.path, entry.specifier);
    }
    const hash = createHash("sha256").update(found[1]).digest("base64");
    const policy = response.headers.get("content-security-policy") ?? "";
    const scriptSrc = policy.split(";").find((directive) => directive.trim().startsWith("script-src")) ?? "";
    assert.match(scriptSrc, new RegExp(`'sha256-${hash.replace(/[+/]/g, "\\$&")}'`));
    assert.doesNotMatch(scriptSrc, /unsafe-inline|unsafe-eval/);
    assert.doesNotMatch(policy, /style-src[^;]*unsafe-inline/);
    assert.equal(response.headers.get("x-frame-options"), "SAMEORIGIN");
  });

  test("every asset the page and the import map reference is served", async () => {
    const index = await daemon.httpFetch("/");
    const page = await index.text();
    const urls = new Set([...page.matchAll(/(?:src|href)="(\/(?:ui|vendor)\/[^"]+)"/g)].map((found) => found[1]));
    const map = JSON.parse(/<script type="importmap">([\s\S]*?)<\/script>/.exec(page)?.[1] ?? "{}");
    for (const url of Object.values(map.imports)) urls.add(/** @type {string} */ (url));
    for (const url of urls) {
      const response = await daemon.httpFetch(url);
      assert.equal(response.status, 200, url);
      assert.ok(response.headers.get("etag"), `${url} has an etag`);
      await response.arrayBuffer();
    }
  });

  test("GET / is revalidated with its ETag and keeps the import map's hash in the CSP", async () => {
    const first = await daemon.httpFetch("/");
    const etag = first.headers.get("etag") ?? "";
    await first.text();
    assert.equal(first.headers.get("cache-control"), "no-cache");
    const again = await daemon.httpFetch("/", { headers: { "if-none-match": etag } });
    assert.equal(again.status, 304);
    assert.match(again.headers.get("content-security-policy") ?? "", /script-src[^;]*'sha256-/);
    await again.arrayBuffer();
  });

  test("modules are served as JavaScript, revalidated with ETags", async () => {
    const response = await daemon.httpFetch("/ui/js/main.js");
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type") ?? "", /javascript/);
    assert.equal(response.headers.get("cache-control"), "no-cache");
    const etag = response.headers.get("etag") ?? "";
    await response.text();
    const again = await daemon.httpFetch("/ui/js/main.js", { headers: { "if-none-match": etag } });
    assert.equal(again.status, 304);
  });

  test("page loads do not count against the API rate limit", async () => {
    const first = await daemon.httpFetch("/vendor/preact.mjs");
    const etag = first.headers.get("etag") ?? "";
    await first.arrayBuffer();
    const statuses = new Set();
    for (let i = 0; i < 650; i++) {
      const response = await daemon.httpFetch("/vendor/preact.mjs", { headers: { "if-none-match": etag } });
      statuses.add(response.status);
      await response.arrayBuffer();
    }
    assert.deepEqual([...statuses], [304]);
  });

  test("unknown and traversal paths are 404", async () => {
    for (const path of ["/ui/nope.js", "/ui/../package.json", "/ui/%2e%2e/package.json", "/vendor/nope.js"]) {
      const response = await daemon.httpFetch(path);
      assert.equal(response.status, 404, path);
      const body = await response.json();
      assert.equal(body.error.code, "E_NOT_FOUND", path);
    }
  });
});

/**
 * Runs `fn` with the dashboard's fetch going to the daemon over its admin socket.
 * @template T
 * @param {() => Promise<T>} fn
 */
async function asDashboard(fn) {
  const original = globalThis.fetch;
  globalThis.fetch = /** @type {typeof fetch} */ (
    (url, init) =>
      daemon.adminFetch(String(url), {
        method: init?.method,
        headers: /** @type {Record<string, string>} */ (init?.headers),
      })
  );
  try {
    return await fn();
  } finally {
    globalThis.fetch = original;
  }
}

describe("data behind the dashboard", () => {
  test("the cluster view takes the leader from the lease and lists the jobs each node holds", async () => {
    const { services } = daemon;
    const nodeId = daemon.daemon.ctx.nodeId;
    await services.projects.create({ name: "web-nodes", sourceKind: "path", source: "/srv/web-nodes" });
    const job = await services.queue.enqueue({ project: "web-nodes", title: "held", prompt: "x" }, { by: "test" });
    await services.queue.lease({ nodeId });
    try {
      const cluster = await asDashboard(() => loadCluster(new AbortController().signal));
      const self = cluster.nodes.find((node) => node.id === nodeId);
      assert.ok(self, "the serving node is listed");
      assert.equal(self.leader, true);
      assert.equal(self.health, "online");
      assert.deepEqual(
        self.jobs.map((/** @type {any} */ held) => held.id),
        [job.id],
      );
      assert.equal(cluster.leader?.nodeId, nodeId);
    } finally {
      await services.queue.cancel(job.id, { by: "test" });
    }
  });

  test("recent events seed the activity feed, newest first, in the stream's shape", async () => {
    const { eventsLog } = daemon.services;
    await eventsLog.append("alert", { data: { level: "info", text: "first" } });
    await eventsLog.append("alert", { data: { level: "info", text: "second" } });
    const response = await daemon.adminFetch("/api/v1/events/recent?types=alert,job.queued&limit=2");
    assert.equal(response.status, 200);
    const { events } = await response.json();
    assert.deepEqual(
      events.map((/** @type {any} */ event) => [event.type, event.data.text]),
      [
        ["alert", "second"],
        ["alert", "first"],
      ],
    );
    assert.ok(events[0].id > events[1].id);
    assert.deepEqual(Object.keys(events[0]).toSorted(), ["at", "data", "id", "nodeId", "subject", "type"]);
  });
});
