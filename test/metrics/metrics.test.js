import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { link, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { createPaths } from "../../src/core/paths.js";
import { processStartTime } from "../../src/executor/proc.js";
import { stateDir, stateFile } from "../../src/executor/state.js";
import { collectHostStats, diskFor } from "../../src/metrics/host.js";
import { anonymousMetricsAllowed, createModule, tmuxPanePid } from "../../src/metrics/index.js";
import { createProcessSampler, directorySize } from "../../src/metrics/processes.js";
import { createRegistry, escapeLabel } from "../../src/metrics/prometheus.js";
import { startTestDaemon } from "../helpers/daemon.js";

/** @import { HostStats } from '../../src/metrics/host.js' */

/** @type {HostStats} */
const HOST = {
  at: 1,
  cpu: { pct: 12.5, cores: 8 },
  load: [0.5, 0.25, 0.125],
  memory: { total: 16e9, used: 4e9, available: 12e9, swapTotal: 0, swapUsed: 0 },
  disks: [
    { mount: "/", fs: "/dev/sda1", size: 100e9, used: 40e9, pct: 40 },
    { mount: "/home", fs: "/dev/sda2", size: 200e9, used: 50e9, pct: 25 },
  ],
  temperature: { main: 48, max: 61 },
  network: [{ iface: "eth0", rxPerSec: 1000, txPerSec: 200 }],
  uptimeSec: 100,
};

describe("prometheus exposition", () => {
  it("renders HELP, TYPE and escaped labels, and skips empty families", () => {
    const registry = createRegistry();
    registry.family("vespiary_x", "An x\nwith a newline").set(1.5, { name: 'a "quoted" \\ value\n' });
    registry.family("vespiary_empty", "nothing").set(null);
    registry.family("vespiary_total", "count", "counter").set(3);
    assert.equal(
      registry.render(),
      [
        "# HELP vespiary_x An x\\nwith a newline",
        "# TYPE vespiary_x gauge",
        'vespiary_x{name="a \\"quoted\\" \\\\ value\\n"} 1.5',
        "# HELP vespiary_total count",
        "# TYPE vespiary_total counter",
        "vespiary_total 3",
        "",
      ].join("\n"),
    );
    assert.equal(escapeLabel("plain"), "plain");
  });

  it("refuses invalid metric names", () => {
    assert.throws(() => createRegistry().family("bad-name", "x"), TypeError);
  });
});

describe("host stats", () => {
  it("keeps going when a probe fails and drops pseudo filesystems", async () => {
    const stats = await collectHostStats({
      currentLoad: async () => /** @type {any} */ ({ currentLoad: 33.333 }),
      mem: async () => /** @type {any} */ ({ total: 100, available: 60, swaptotal: 0, swapused: 0 }),
      fsSize: async () =>
        /** @type {any} */ ([
          { mount: "/", fs: "/dev/x", type: "ext4", size: 10, used: 5, use: 50 },
          { mount: "/run", fs: "tmpfs", type: "tmpfs", size: 10, used: 1, use: 10 },
        ]),
      cpuTemperature: async () => {
        throw new Error("no sensors");
      },
      networkStats: async () => /** @type {any} */ ([{ iface: "lo", rx_sec: 5, tx_sec: 5 }]),
    });
    assert.equal(stats.cpu.pct, 33.33);
    assert.equal(stats.memory.used, 40);
    assert.deepEqual(
      stats.disks.map((disk) => disk.mount),
      ["/"],
    );
    assert.deepEqual(stats.temperature, { main: null, max: null });
    assert.deepEqual(stats.network, []);
  });

  it("finds the filesystem a path lives on", () => {
    assert.equal(diskFor(HOST.disks, "/home/me/.vespiary")?.mount, "/home");
    assert.equal(diskFor(HOST.disks, "/var/lib/vespiary")?.mount, "/");
    assert.equal(diskFor(HOST.disks, "/homework")?.mount, "/");
  });
});

describe("process sampling", () => {
  it("measures a running job's process tree and its worktree", async (t) => {
    const start = await processStartTime(process.pid);
    if (start === null) {
      t.skip("no /proc");
      return;
    }
    const home = await mkdtemp(join(tmpdir(), "vespiary-metrics-"));
    const child = spawn(
      process.execPath,
      ["-e", "const end = Date.now() + 400; while (Date.now() < end); setTimeout(() => {}, 5000)"],
      {
        stdio: "ignore",
      },
    );
    t.after(async () => {
      child.kill("SIGKILL");
      await rm(home, { recursive: true, force: true });
    });
    const paths = createPaths(home);
    const jobId = "j_metrics1";
    const files = paths.job(jobId);
    const worktree = join(home, "wt");
    await mkdir(files.dir, { recursive: true });
    await mkdir(stateDir(paths), { recursive: true });
    await mkdir(worktree);
    await writeFile(join(worktree, "data.bin"), Buffer.alloc(64 * 1024, 1));
    await writeFile(
      stateFile(paths, jobId),
      JSON.stringify({ phase: "launched", launcher: "detached", workspace: { cwd: worktree } }),
    );
    await sleep(50);
    const pid = /** @type {number} */ (child.pid);
    const startTime = await processStartTime(pid);
    await writeFile(files.pidfile, JSON.stringify({ pid, startTime }));

    const sampler = createProcessSampler({ paths });
    const first = await sampler.sample();
    assert.equal(first.jobs.length, 1);
    assert.equal(first.jobs[0]?.id, jobId);
    assert.equal(first.jobs[0]?.cpuPct, null, "a rate needs two readings");
    assert.ok((first.jobs[0]?.rssBytes ?? 0) > 1024 * 1024);
    assert.ok((first.jobs[0]?.diskBytes ?? 0) >= 64 * 1024);
    await sleep(200);
    const second = await sampler.sample();
    assert.ok((second.jobs[0]?.cpuPct ?? -1) >= 0);
  });

  it("sizes directories like du, counting hard links once", async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "vespiary-du-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    await writeFile(join(dir, "a"), Buffer.alloc(8192, 1));
    await link(join(dir, "a"), join(dir, "b"));
    const size = await directorySize(dir);
    assert.ok(size !== null && size >= 8192 && size < 3 * 8192);
    const missing = await directorySize(join(dir, "missing"));
    assert.equal(missing, null);
  });
});

describe("metrics module", () => {
  it("serves /metrics to loopback and read tokens, and the overview to read roles", async (t) => {
    const daemon = await startTestDaemon({
      modules: [createModule({ collect: async () => HOST, orchestratorPid: async () => null })],
    });
    t.after(() => daemon.stop());
    const response = await daemon.httpFetch("/metrics");
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type") ?? "", /^text\/plain; version=0\.0\.4/);
    const text = await response.text();
    assert.match(text, /^vespiary_info\{version="[^"]+",node="[^"]+"\} 1$/m);
    assert.match(text, /^vespiary_node_cpu_percent\{node="[^"]+"\} 12\.5$/m);
    assert.match(text, /^vespiary_node_load\{node="[^"]+",period="5m"\} 0\.25$/m);
    assert.match(text, /^vespiary_approvals_pending 0$/m);

    const { token } = await daemon.services.tokens.create({ label: "prom", role: "observer" });
    const withToken = await daemon.httpFetch("/metrics", { token });
    assert.equal(withToken.status, 200);
    const agent = await daemon.services.tokens.create({ label: "job", role: "agent" });
    const local = await daemon.httpFetch("/metrics", { token: agent.token });
    assert.equal(local.status, 200, "an agent on this host reads loopback metrics with or without its token");
    const badToken = await daemon.httpFetch("/metrics", { token: "vsp_nope" });
    assert.equal(badToken.status, 401);
    const proxied = await daemon.httpFetch("/metrics", { headers: { "x-forwarded-for": "203.0.113.9" } });
    assert.equal(proxied.status, 401, "a reverse proxy on loopback relays requests from anywhere");

    const overview = await daemon.adminFetch("/api/v1/metrics/overview");
    assert.equal(overview.status, 200);
    /** @type {any} */
    const body = await overview.json();
    assert.equal(body.host.cpu.pct, 12.5);
    assert.deepEqual(body.processes.jobs, []);
    assert.ok(Array.isArray(body.usage.day));
  });
});

/**
 * @param {{ isSocket?: boolean, address?: string, headers?: Record<string, string> }} options
 * @returns {any}
 */
const request = ({ isSocket = false, address = "127.0.0.1", headers = { host: "127.0.0.1:7700" } }) => ({
  isSocket,
  socket: { remoteAddress: address },
  headers,
});

describe("anonymous /metrics", () => {
  it("is allowed over the socket and from loopback when nothing says the request was relayed", () => {
    assert.equal(anonymousMetricsAllowed(request({ isSocket: true, address: "203.0.113.9" }), true), true);
    assert.equal(anonymousMetricsAllowed(request({}), false), true);
    assert.equal(anonymousMetricsAllowed(request({ address: "::1", headers: { host: "[::1]:7700" } }), false), true);
    assert.equal(anonymousMetricsAllowed(request({ headers: { host: "localhost" } }), false), true);
  });

  it("is refused behind a proxy, with forwarding headers, a public Host or a remote peer", () => {
    assert.equal(anonymousMetricsAllowed(request({}), true), false);
    assert.equal(anonymousMetricsAllowed(request({}), "127.0.0.1"), false);
    for (const name of ["x-forwarded-for", "forwarded", "x-real-ip"]) {
      const headers = { host: "127.0.0.1:7700", [name]: "203.0.113.9" };
      assert.equal(anonymousMetricsAllowed(request({ headers }), false), false, name);
    }
    assert.equal(anonymousMetricsAllowed(request({ headers: { host: "vespiary.example.com" } }), false), false);
    assert.equal(anonymousMetricsAllowed(request({ headers: {} }), false), false);
    assert.equal(anonymousMetricsAllowed(request({ address: "203.0.113.9" }), false), false);
  });
});

describe("orchestrator pane", () => {
  it("asks the orchestrator's own tmux runner and reads a missing session as no pane", async () => {
    /** @type {string[][]} */
    const calls = [];
    const pid = await tmuxPanePid(async (args) => {
      calls.push(args);
      return "4242\n";
    });
    assert.equal(pid, 4242);
    assert.equal(calls[0]?.[0], "list-panes");
    const missing = await tmuxPanePid(async () => {
      throw new Error("tmux list-panes failed: no server running");
    });
    assert.equal(missing, null);
  });
});
