import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { access, mkdir, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { loadBootstrapConfig } from "../../src/config/bootstrap.js";
import { createLogger } from "../../src/core/logger.js";
import { VERSION } from "../../src/core/version.js";
import { startDaemon } from "../../src/daemon.js";
import { startTestDaemon } from "../helpers/daemon.js";

const run = promisify(execFile);
const BIN = fileURLToPath(new URL("../../bin/vespiary.js", import.meta.url));

describe("daemon", () => {
  it("writes a pidfile, keeps the socket and master key private and cleans up on stop", async () => {
    const d = await startTestDaemon();
    const pid = await readFile(join(d.home, "run", "vespiary.pid"), "utf8");
    assert.equal(pid.trim(), String(process.pid));
    const info = await stat(d.socket);
    assert.equal(info.mode & 0o777, 0o600);
    const key = await stat(join(d.home, "master.key"));
    assert.equal(key.mode & 0o777, 0o600);
    const nodes = await d.services.nodes.list();
    assert.equal(nodes[0]?.version, VERSION);
    await d.daemon.stop();
    await assert.rejects(access(d.socket));
    await assert.rejects(access(join(d.home, "run", "vespiary.pid")));
    await d.stop();
  });

  it("applies the seed and mounts module routes under /api/v1 and at the root", async () => {
    const d = await startTestDaemon({
      seed: {
        settings: { instance: { name: "seeded" } },
        projects: [{ name: "seeded-project", sourceKind: "path", source: "/srv/s" }],
        people: [],
        accounts: [],
      },
      modules: [
        {
          name: "probe",
          async routes(app) {
            app.get("/probe", async () => ({ ok: "api" }));
          },
          async rootRoutes(app) {
            app.get("/probe-root", async () => ({ ok: "root" }));
          },
        },
      ],
    });
    try {
      const instance = await d.services.settings.get("instance");
      assert.equal(instance.name, "seeded");
      const project = await d.services.projects.get("seeded-project");
      assert.equal(project.sourceKind, "path");
      const api = await d.adminFetch("/api/v1/probe");
      const apiBody = await api.json();
      assert.deepEqual(apiBody, { ok: "api" });
      const root = await d.adminFetch("/probe-root");
      const rootBody = await root.json();
      assert.deepEqual(rootBody, { ok: "root" });
    } finally {
      await d.stop();
    }
  });

  it("reclaims expired leases on its timer", async () => {
    const d = await startTestDaemon({ intervals: { reclaimMs: 20 }, queue: { leaseTtlMs: 30 } });
    try {
      await d.services.projects.create({ name: "p", sourceKind: "path", source: "/srv/p" });
      const job = await d.services.queue.enqueue({ project: "p", title: "t", prompt: "x" }, { by: "test" });
      await d.services.queue.lease({ nodeId: "n_dead" });
      const requeued = await d.daemon.ctx.events.waitFor("job.requeued", (event) => event.subjectId === job.id, 2000);
      assert.equal(requeued?.data.reason, "retry");
    } finally {
      await d.stop();
    }
  });

  it("replaces a stale socket but refuses to start next to a live daemon", async () => {
    const home = await mkdtemp(join(tmpdir(), "vsp-"));
    const env = { VESPIARY_HOME: home, VESPIARY_LISTEN_PORT: "0" };
    await mkdir(join(home, "run"), { recursive: true });
    const socket = join(home, "run", "vespiary.sock");
    const child = spawn(process.execPath, [
      "-e",
      `require('node:net').createServer().listen(${JSON.stringify(socket)}, () => process.stdout.write('up'))`,
    ]);
    await once(/** @type {import('node:stream').Readable} */ (child.stdout), "data");
    child.kill("SIGKILL");
    await once(child, "exit");
    await access(socket);
    const config = await loadBootstrapConfig({ env });
    const log = createLogger({ level: "silent" });
    const first = await startDaemon({ env, config, log, modules: [], handleSignals: false });
    try {
      await assert.rejects(startDaemon({ env, config, log, modules: [], handleSignals: false }), {
        code: "E_CONFLICT",
        message: `a Vespiary daemon is already running for ${home} (pid ${process.pid})`,
      });
      const other = await mkdtemp(join(tmpdir(), "vsp-"));
      const port = new URL(first.url).port;
      const otherEnv = { VESPIARY_HOME: other, VESPIARY_LISTEN: `127.0.0.1:${port}` };
      const otherConfig = await loadBootstrapConfig({ env: otherEnv });
      await assert.rejects(
        startDaemon({ env: otherEnv, config: otherConfig, log, modules: [], handleSignals: false }),
        { code: "E_CONFLICT", message: new RegExp(`127\\.0\\.0\\.1:${port} is already in use`) },
      );
      await rm(other, { recursive: true, force: true });
    } finally {
      await first.stop();
      await rm(home, { recursive: true, force: true });
    }
  });

  it("prints its version from the CLI", async () => {
    const { stdout } = await run(process.execPath, [BIN, "version"]);
    assert.equal(stdout.trim(), VERSION);
  });
});
