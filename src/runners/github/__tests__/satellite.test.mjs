import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { OP_PARAMS, OP_RESULTS } from '#cluster/tunnel/protocol.mjs';
import { SECOND_MS } from '#core/constants.mjs';
import { createLogger } from '#core/logger.mjs';
import { assertAccessible } from '#runners/__tests__/paths.mjs';
import { createRunnerFiles } from '#runners/files.mjs';
import { runnerLayout } from '#runners/manifest.mjs';
import { setNodeRunnerDeps } from '#runners/node-deps.mjs';
import { createReconciler } from '#runners/reconciler.mjs';
import { createCiDriver } from '#test/ci-driver.mjs';
import { TEST_NODE_ID } from '#test/constants.mjs';
import { startFakeGithub } from '#test/fake-github.mjs';
import { createTestServices } from '#test/services.mjs';
import { waitUntil } from '#test/wait.mjs';

import { createGithubHost } from '../host.mjs';
import { githubInstallOptions, githubManifest } from '../install.mjs';
import { nodeCiOps } from '../node-ops.mjs';
import { cachePaths } from '../release.mjs';
import { captureEnvironment } from './environment.mjs';

/** @import { TestServices } from '#test/types.d.ts' */

const TOKEN = 'github_pat_11FAKEFAKEFAKE0123456789abcdefghijkl';
const SATELLITE = 'n_satellite01';
const VERSION = '2.339.1';

/**
 * A silent logger that keeps its lines.
 *
 * @param {string[]} lines - Where the lines go
 * @returns {any} The logger
 */
const keptLogger = lines =>
  createLogger({
    level: 'debug',
    destination: { write: (/** @type {string} */ line) => lines.push(line) },
  });

describe('GitHub Actions pools on a satellite', () => {
  /** @type {TestServices} */
  let t;
  /** @type {TestServices} */
  let s;
  /** @type {string} */
  let dir;
  /** @type {string} */
  let control;
  /** @type {Awaited<ReturnType<typeof startFakeGithub>>} */
  let fake;
  /** @type {ReturnType<typeof createCiDriver>} */
  let driver;
  /** @type {ReturnType<typeof githubManifest>} */
  let manifest;
  /** @type {string[]} */
  let logs;
  /** @type {{ op: string, params: string }[]} */
  let calls;
  /** @type {string[]} */
  let envFiles;
  /** @type {string[]} */
  let installs;
  let online = true;
  let cleanupClockOffset = 0;
  /** @type {string | null} */
  let fetchFails = null;
  /** The satellite's last runner fetch, which runs in the background. */
  let fetching = Promise.resolve();
  /** @type {any} */
  let ops;
  /** @type {ReturnType<typeof createReconciler>} */
  let reconciler;
  /** @type {any} */
  let satCtx;
  /** @type {any} */
  let satDeps;
  /**
   * What the fake tunnel does around a call: hold or fail it before the
   * node sees it, or send it twice as a reconnect would.
   *
   * @type {{ before?: (op: string) => unknown, resend?: (op: string) => boolean }}
   */
  let hooks = {};
  /** When the satellite's current tunnel came up. */
  let connectedAt = 1;
  /** A runner fetch waits for this, when set. */
  /** @type {Promise<void> | null} */
  let fetchHold = null;

  /**
   * The primary's tunnel to the satellite, as the hub and the node's client
   * would carry a call: parameters checked on the node, answers on the
   * primary, both through JSON.
   */
  const tunnel = {
    connected: (/** @type {string} */ id) => online && id === SATELLITE,
    info: () => ({ since: connectedAt }),
    /**
     * One call.
     *
     * @param {string} nodeId - The node
     * @param {string} op - The op
     * @param {Record<string, unknown>} [params] - Its parameters
     * @returns {Promise<any>} The answer
     */
    async call(nodeId, op, params = {}) {
      assert.equal(nodeId, SATELLITE);

      const wire = JSON.stringify(params);
      const schemas = /** @type {any} */ (OP_PARAMS);
      const results = /** @type {any} */ (OP_RESULTS);

      calls.push({ op, params: wire });

      const parsed = schemas[op].parse(JSON.parse(wire));

      await hooks.before?.(op);

      let answer = await ops[op](parsed);

      if (hooks.resend?.(op)) {
        // The tunnel dropped before the answer: the call book sends the
        // call again on the next one.
        answer = await ops[op](parsed);
      }

      // Through JSON, as the frame carries it.
      const frame = JSON.stringify(answer);

      return results[op].parse(JSON.parse(frame));
    },
  };

  /** Reset the two nodes and the simulated tunnel for a new pool. */
  const resetCluster = async () => {
    t = await createTestServices();
    s = await createTestServices({ nodeId: SATELLITE });
    dir = await mkdtemp(join(tmpdir(), 'vespiary-gha-sat-'));
    control = join(dir, 'control');
    await mkdir(control);
    await mkdir(join(dir, 'home', 'runners', 'github'), { recursive: true });
    online = true;
    cleanupClockOffset = 0;
    fetchFails = null;
    hooks = {};
    connectedAt = 1;
    fetchHold = null;
    logs = [];
    calls = [];
    envFiles = [];
    installs = [];

    await t.services.nodes.register({
      id: TEST_NODE_ID,
      name: 'primary',
      role: 'standalone',
      version: '0.0.0',
      capabilities: ['agents'],
    });
    await t.services.nodes.register({
      id: SATELLITE,
      name: 'gpu-box',
      role: 'satellite',
      version: '0.0.0',
      capabilities: ['runners'],
    });
    await s.services.nodes.register({
      id: SATELLITE,
      name: 'gpu-box',
      role: 'satellite',
      version: '0.0.0',
      capabilities: ['runners'],
    });
  };
  /** Advertise a private repository and a pinned Linux release. */
  const prepareGithub = async () => {
    manifest = githubManifest(
      githubInstallOptions(
        {
          maxSlots: 2,
          root: join(dir, 'root'),
          vespiaryHome: join(dir, 'home'),
          arch: 'x64',
        },
        null
      ),
      null
    );
    fake = await startFakeGithub();
    fake.repos['acme/api'] = { private: true, visibility: 'private' };
    fake.downloads = [
      {
        os: 'linux',
        architecture: 'x64',
        download_url: `https://github.com/actions/runner/releases/download/v${VERSION}/actions-runner-linux-x64-${VERSION}.tar.gz`,
        filename: `actions-runner-linux-x64-${VERSION}.tar.gz`,
        sha256_checksum: 'a'.repeat(64),
      },
    ];
  };
  /**
   * Fetches the runner as a satellite would: into the cache.
   *
   * @param {string} root - The runners root
   * @param {any} download - The archive
   * @returns {Promise<string>} The version
   */
  const fakeInstall = async (root, download) => {
    installs.push(download.url);

    if (fetchHold) {
      await fetchHold;
    }

    if (fetchFails) {
      throw new Error(fetchFails);
    }

    await mkdir(dirname(cachePaths(root).current), { recursive: true });
    await writeFile(cachePaths(root).current, `${download.version}\n`);

    return download.version;
  };
  /** Only the satellite owns a local installation. */
  const attachSatellite = () => {
    driver = createCiDriver({
      manifest,
      dir: control,
      now: () => t.clock.now() + cleanupClockOffset,
    });

    captureEnvironment(driver, manifest, envFiles, mode =>
      assert.equal(mode, '600')
    );

    satCtx = {
      services: s.services,
      nodeId: SATELLITE,
      log: keptLogger(logs),
      clock: t.clock,
      config: { cluster: { capacity: null } },
    };

    satDeps = {
      driver,
      probe: async () => ({ ok: false, body: null, error: 'none' }),
      files: createRunnerFiles(),
      readManifest: async () => manifest,
      readCodexManifest: async () => null,
      github: { fetch, apiUrl: 'http://127.0.0.1:1', now: t.clock.now },
      host: {
        diskFree: async () => 500 * 1024 ** 3,
        workerAlive: async () => false,
        memoryOf: async () => 64 * 1024 ** 2,
        ensureRunner: async () => {
          throw new Error('a satellite never asks GitHub');
        },
        installRunner: (
          /** @type {string} */ root,
          /** @type {any} */ download
        ) => {
          const run = fakeInstall(root, download);

          fetching = (async () => {
            try {
              await run;
            } catch {
              // The pool reports it.
            }
          })();

          return run;
        },
      },
    };
    setNodeRunnerDeps(satCtx, satDeps);
    ops = nodeCiOps(satCtx);
  };
  /** Route the primary's operations through the test tunnel. */
  const attachPrimary = () => {
    const ctx = {
      services: t.services,
      nodeId: TEST_NODE_ID,
      log: keptLogger(logs),
      clock: t.clock,
      events: t.events,
      url: () => 'http://127.0.0.1:7700',
      isLeader: () => true,
      config: { cluster: { capacity: null } },
    };

    reconciler = createReconciler(/** @type {any} */ (ctx), {
      // The primary has no install of its own: every unit is the
      // satellite's.
      driver: /** @type {any} */ ({
        show: async () => {
          throw new Error('the primary drives no local unit here');
        },
      }),
      probe: async () => ({ ok: false, body: null, error: 'none' }),
      files: createRunnerFiles(),
      readManifest: async () => null,
      readCodexManifest: async () => null,
      github: { fetch, apiUrl: fake.url, now: t.clock.now },
      host: /** @type {any} */ ({}),
      tunnel: () => tunnel,
    });
  };
  beforeEach(async () => {
    await resetCluster();
    await prepareGithub();
    attachSatellite();
    attachPrimary();
  });

  afterEach(async () => {
    await driver.stopAll();
    await fake.close();
    await t.cleanup();
    await s.cleanup();
    await rm(dir, { recursive: true, force: true });
  });

  /**
   * One reconcile on the primary, after time passes for the runner list to
   * be read again. The satellite heartbeats meanwhile.
   *
   * @param {number} [ms] - How long passes first
   * @returns {Promise<void>}
   */
  const tick = async (ms = 31 * SECOND_MS) => {
    t.clock.advance(ms);

    if (online) {
      await t.services.nodes.heartbeat(SATELLITE);
    }

    await reconciler.satellites();
  };

  /**
   * Adds a GitHub pool on the satellite and starts it.
   *
   * @returns {Promise<any>} The pool
   */
  const addRunning = async () => {
    const pool = await t.services.runners.addPool({
      node: SATELLITE,
      kind: 'github',
      name: 'ci',
      instances: 1,
      secret: JSON.stringify({ type: 'token', token: TOKEN }),
      options: { scope: 'repo:acme/api' },
    });

    await t.services.runners.setDesired(pool.id, { desired: 'running' });

    return pool;
  };

  /**
   * A slot's status, as the primary stored it.
   *
   * @param {string} id - The pool
   * @returns {Promise<any>} The status
   */
  const slot = async id => {
    const slots = await t.services.runners.listSlots(id);

    return slots.find(item => item.n === 1)?.status;
  };

  /**
   * The runner the fake API knows for a name.
   *
   * @param {string} name - The runner's name
   * @returns {any} The runner
   */
  const registered = name =>
    [...fake.runners.values()].find(runner => runner.name === name);

  /**
   * Tells a fake runner what to do.
   *
   * @param {string} name - The runner's name
   * @param {object} value - The control
   * @returns {Promise<void>}
   */
  const tell = async (name, value) => {
    const file = join(control, `${name}.json`);

    await writeFile(`${file}.tmp`, JSON.stringify(value));
    await rename(`${file}.tmp`, file);
  };

  /**
   * Runs ticks until the satellite has the runner and the first one starts.
   *
   * @param {string} id - The pool
   * @returns {Promise<string>} The runner's name, once online
   */
  const started = async id => {
    await tick();
    await fetching;
    await tick();

    const status = await slot(id);

    await waitUntil(() => registered(status.runnerName)?.status === 'online', {
      what: 'the runner to come online',
    });

    return status.runnerName;
  };

  /**
   * How many times a slot unit was started on the satellite.
   *
   * @returns {number} The starts
   */
  const starts = () =>
    driver.calls.filter(call => call.startsWith('start')).length;

  it('retries cleanup on the satellite without sending a registration or starting a listener', async () => {
    const params = /** @type {any} */ (OP_PARAMS)['ci.start'];
    const request = { slot: 1, startId: 'cleanup-only', cleanupOnly: true };
    assert.equal(
      params.safeParse({ ...request, jitConfig: 'QUJD' }).success,
      false
    );
    await assert.rejects(
      ops['ci.start']({ ...request, slot: 9, startId: 'unknown-slot' }),
      /not a GitHub Actions slot/
    );

    const pool = await addRunning();
    const name = await started(pool.id);
    await assert.rejects(ops['ci.start'](request), /slot 1 still runs/);
    driver.failCleanup.add(1);
    await tell(name, { exit: 0 });
    await driver.exited(1);
    await tick();
    driver.failCleanup.delete(1);
    await tick();
    assert.equal(envFiles[1], '');
    assert.equal(driver.running.size, 0);
    assert.equal(fake.jitBodies.length, 1);
    await tick();
    assert.equal(fake.jitBodies.length, 2);
  });

  for (const offset of [-60_000, 60_000]) {
    it(`accepts a cleanup retry receipt after the satellite clock offset changes from 3600000 to ${offset} ms`, async () => {
      const pool = await addRunning();
      const name = await started(pool.id);
      const record = runnerLayout(manifest).ciState(1);
      cleanupClockOffset = 3_600_000;
      driver.failCleanup.add(1);
      await tell(name, { exit: 0 });
      await driver.exited(1);
      const failedReport = await readFile(record, 'utf8');
      const failedAt = Number(failedReport.split(' ')[1]);
      await tick();
      const fault = await slot(pool.id);
      assert.equal(fault.state, 'out-of-service');

      // Keep the cutoff an older primary would have persisted.
      await t.services.runners.recordSlotStatus(pool.id, 1, {
        ...fault,
        cleanupAfter: failedAt * SECOND_MS,
      });
      // A previous success is still stale. Root has yet to publish a retry.
      await writeFile(`${record}.old`, `ok ${failedAt + 1}\n`);
      await rename(`${record}.old`, record);
      await tick(0);
      const waiting = await slot(pool.id);
      assert.equal(waiting.state, 'out-of-service');
      assert.equal(starts(), 1);

      cleanupClockOffset = offset;
      driver.failCleanup.delete(1);
      await tick();
      assert.equal(envFiles[1], '');
      assert.equal(fake.jitBodies.length, 1);

      attachPrimary();
      ops = nodeCiOps(satCtx);
      await tick(0);
      assert.equal(fake.jitBodies.length, 2);
      const restored = await slot(pool.id);
      assert.equal(restored.outOfService, null);
      assert.equal(restored.cleanupBefore, undefined);
      assert.equal(restored.cleanupAfter, undefined);
    });
  }

  it('mints on the primary and starts the runner on the satellite, which never sees the credential', async () => {
    const pool = await addRunning();

    await tick();
    assert.equal(
      fake.count(/POST .*generate-jitconfig/),
      0,
      'nothing is minted before the satellite has the runner'
    );
    assert.deepEqual(installs, [fake.downloads[0].download_url]);

    const name = await started(pool.id);
    const [body] = fake.jitBodies;

    assert.equal(fake.count(/POST .*generate-jitconfig/), 1);
    assert.match(body.name, /^vsp-gpu-box-[a-z0-9]{4}-1-[a-z0-9]{6}$/);
    assert.ok(body.labels.includes('vespiary-node-gpu-box'));
    assert.match(envFiles[0] ?? '', /^ACTIONS_RUNNER_INPUT_JITCONFIG=/);

    await tick();
    const idle = await slot(pool.id);
    const stored = await t.services.runners.getPool(pool.id);

    assert.equal(idle.state, 'idle');
    assert.equal(idle.runnerName, name);
    assert.equal(stored.status.state, 'running');

    // The token stays on the primary: GitHub saw it, the satellite did not.
    // The JIT config crossed the tunnel once, for its start, and went
    // nowhere else.
    const jit = fake.jitConfigs[0] ?? 'x';
    const tunnelled = JSON.stringify(calls);
    const slots = await t.services.runners.listSlots(pool.id);
    const kept = JSON.stringify([stored, slots, t.recorded, s.recorded, logs]);

    assert.equal(tunnelled.includes(TOKEN), false);
    assert.equal(kept.includes(TOKEN), false);
    assert.equal(kept.includes(jit), false);
    assert.deepEqual(
      calls.filter(call => call.params.includes(jit)).map(call => call.op),
      ['ci.start']
    );
    assert.ok(fake.calls.every(call => call.auth === `Bearer ${TOKEN}`));
  });

  it('records the job the satellite reports, then mints a fresh runner for the slot', async () => {
    const pool = await addRunning();
    const first = await started(pool.id);

    await tell(first, { job: { repo: 'acme/api', workflow: 'CI', runId: 77 } });
    await waitUntil(() => registered(first)?.busy === true, { what: 'busy' });

    // The fake runner turns busy on GitHub before it writes the job's hook
    // event, so a pass can run between the two: tick until a pass has seen it.
    let busy = await slot(pool.id);

    for (let pass = 0; pass < 20 && !busy?.job; pass++) {
      await tick();
      busy = await slot(pool.id);
    }

    assert.equal(busy.state, 'busy');
    assert.equal(
      busy.job.url,
      'https://github.com/acme/api/actions/runs/77/attempts/1'
    );

    await tell(first, {
      job: { repo: 'acme/api', runId: 77 },
      finish: true,
      exit: 0,
    });
    await driver.exited(1);
    await tick();

    const jobs = await t.services.kv.get('runners', `github-jobs:${pool.id}`);
    const next = await slot(pool.id);

    assert.equal(jobs.length, 1);
    assert.equal(jobs[0].result, 'completed');
    assert.equal(fake.count(/POST .*generate-jitconfig/), 2);
    assert.notEqual(next.runnerName, first);
    assert.ok(driver.running.has(1));
  });

  it('mints nothing for an offline or draining satellite, and says why', async () => {
    const pool = await addRunning();

    await tick();
    await t.services.nodes.setDraining(SATELLITE, true, { by: 'test' });
    await tick();
    await tick();
    assert.equal(fake.count(/POST .*generate-jitconfig/), 0, 'draining');

    await t.services.nodes.setDraining(SATELLITE, false, { by: 'test' });
    online = false;
    await tick(2 * 60 * SECOND_MS);

    const down = await t.services.runners.getPool(pool.id);

    assert.equal(fake.count(/POST .*generate-jitconfig/), 0, 'offline');
    assert.equal(down.status.state, 'down');
    assert.match(String(down.status.lastError), /gpu-box is offline/);
  });

  it('stops the runner and deletes its registration, so the pool can be removed', async () => {
    const pool = await addRunning();
    const name = await started(pool.id);

    await t.services.runners.setDesired(pool.id, { desired: 'stopped' });
    await tick();
    await driver.exited(1);
    await tick();

    const stopped = await t.services.runners.getPool(pool.id);

    assert.equal(registered(name), undefined);
    assert.equal(stopped.status.state, 'stopped');
    assert.equal(stopped.status.registrations, 0);
    await t.services.runners.removePool(pool.id);
  });

  it('answers a resent start or observation once, and refuses slots root did not install', async () => {
    const pool = await addRunning();

    await started(pool.id);

    const again = await ops['ci.start']({
      slot: 1,
      startId: 'start-0000-resent',
      jitConfig: 'QUJD',
    }).catch((/** @type {any} */ error) => error);

    assert.match(String(again.message), /slot 1 still runs/);
    await assert.rejects(
      ops['ci.start']({
        slot: 1,
        startId: 'start-0000-resent',
        jitConfig: 'QUJD',
      }),
      /slot 1 still runs/,
      'the same start gets the same answer'
    );
    await assert.rejects(
      ops['ci.stop']({ slot: 9 }),
      /slot 9 is not a GitHub Actions slot/
    );

    const first = await ops['ci.observe']({ passId: 'pass-0001', slots: [1] });
    const resent = await ops['ci.observe']({ passId: 'pass-0001', slots: [1] });

    assert.equal(resent, first);
    assert.equal(
      driver.calls.filter(call => call.startsWith('start')).length,
      1
    );
  });

  it('refuses the primary without the runners capability, and reports a node without GitHub slots', async () => {
    const pool = await addRunning();

    await s.services.nodes.setCapabilities(
      SATELLITE,
      { enable: [], disable: ['runners'] },
      { by: 'primary' }
    );
    await tick();

    const refused = await t.services.runners.getPool(pool.id);

    assert.equal(refused.status.state, 'down');
    assert.match(
      String(refused.status.lastError),
      /does not have the runners capability/
    );

    await s.services.nodes.setCapabilities(
      SATELLITE,
      { enable: ['runners'], disable: [] },
      { by: 'primary' }
    );
    manifest = { ...manifest, github: undefined };
    await tick();

    const missing = await t.services.runners.getPool(pool.id);

    assert.equal(missing.status.state, 'not-installed');
    assert.match(String(missing.status.detail), /as root on gpu-box/);
  });

  it('starts nothing while the satellite cannot fetch the runner, and says why', async () => {
    const pool = await addRunning();

    fetchFails = 'download refused';
    await tick();
    await fetching;
    await tick();

    const failed = await t.services.runners.getPool(pool.id);

    assert.equal(fake.count(/POST .*generate-jitconfig/), 0);
    assert.ok(/** @type {any} */ (failed.status).problems.includes('register'));
    assert.match(
      String(failed.status.lastError),
      /gpu-box could not fetch runner 2\.339\.1: download refused/
    );

    // Past the back-off, a fetch that works lets the pool start.
    fetchFails = null;
    await tick(16 * 60 * SECOND_MS);
    await fetching;
    await tick();
    assert.equal(fake.count(/POST .*generate-jitconfig/), 1);
  });

  it('keeps no more runners warm than the job limit a satellite that runs agents reports', async () => {
    await t.services.nodes.setCapabilities(
      SATELLITE,
      { enable: ['agents'], disable: [] },
      { by: 'test' }
    );
    await t.services.nodes.heartbeat(SATELLITE, {
      stats: {
        jobCapacity: {
          limit: 1,
          source: 'settings',
          node: null,
          settings: 1,
          runnerSlots: 0,
        },
      },
    });
    const pool = await addRunning();

    await t.services.runners.updatePool(pool.id, { instances: 2 });
    await tick();
    await fetching;
    await tick();
    await tick();

    assert.equal(fake.count(/POST .*generate-jitconfig/), 1);
  });

  it(
    'reconciles this node while a satellite does not answer',
    { timeout: 5000 },
    async () => {
      await addRunning();
      const asked = Promise.withResolvers();
      const reply = Promise.withResolvers();
      hooks = {
        before() {
          asked.resolve(undefined);
          return reply.promise;
        },
      };

      const pending = reconciler.satellites();
      await asked.promise;
      try {
        await reconciler.tick();
        assert.equal(calls.length, 1, 'the tick asked the satellite nothing');
      } finally {
        reply.resolve(undefined);
        await pending;
      }
    }
  );

  it('records the pass when a start fails, backs the slot off and starts it later', async () => {
    const pool = await addRunning();
    let failures = 1;

    hooks = {
      before: op => {
        if (op === 'ci.start' && failures > 0) {
          failures -= 1;
          throw new Error('node n_satellite01 did not answer in time');
        }
      },
    };
    await tick();
    await fetching;
    await tick();

    const failed = await slot(pool.id);

    assert.equal(failed.state, 'backoff');
    assert.match(failed.lastError, /did not answer in time/);
    assert.equal(fake.count(/POST .*generate-jitconfig/), 1);
    assert.equal(fake.runners.size, 0, 'its registration was deleted');

    await tick(2 * 60 * SECOND_MS);

    const status = await slot(pool.id);

    await waitUntil(() => registered(status.runnerName)?.status === 'online', {
      what: 'the runner to come online',
    });
    assert.equal(fake.count(/POST .*generate-jitconfig/), 2);
    assert.equal(status.lastError, null);
  });

  it('starts a slot once when the tunnel drops around its start, or the satellite restarts', async () => {
    const pool = await addRunning();

    hooks = { resend: op => op === 'ci.start' };
    await started(pool.id);

    const sent = calls.find(call => call.op === 'ci.start');
    const params = JSON.parse(sent?.params ?? '{}');

    assert.equal(starts(), 1);

    // A new daemon on the satellite: its in-memory answers are gone, but the
    // id kept beside the start file says this start already ran.
    ops = nodeCiOps(satCtx);

    const again = await ops['ci.start'](params);

    assert.deepEqual(again, { started: true });
    assert.equal(starts(), 1);
    await assert.rejects(
      ops['ci.start']({ ...params, startId: 'start-0000-other' }),
      /slot 1 still runs/
    );
  });

  it('keeps a pass of a tunnel that moved away from recording over the new holder', async () => {
    const pool = await addRunning();

    await tick();

    const before = await t.services.runners.getPool(pool.id);

    hooks = {
      before: op => {
        if (op === 'ci.observe') {
          connectedAt += 1;
        }
      },
    };
    await tick();

    const after = await t.services.runners.getPool(pool.id);

    assert.equal(after.observedAt, before.observedAt);
  });

  it('fetches runners only from the actions/runner release, one at a time', async () => {
    const release = {
      version: VERSION,
      filename: `actions-runner-linux-x64-${VERSION}.tar.gz`,
      sha256: 'a'.repeat(64),
    };
    const params = /** @type {any} */ (OP_PARAMS)['ci.release'];

    assert.equal(
      params.safeParse({ ...release, url: 'https://evil.example/r.tgz' })
        .success,
      false,
      'the primary names no address'
    );
    await assert.rejects(
      ops['ci.release']({
        ...release,
        filename: `actions-runner-linux-arm64-${VERSION}.tar.gz`,
      }),
      /is not actions-runner-linux-x64-2\.339\.1\.tar\.gz/
    );

    const hold = Promise.withResolvers();

    fetchHold = /** @type {Promise<void>} */ (hold.promise);

    const first = await ops['ci.release'](release);
    const newer = {
      ...release,
      version: '2.340.0',
      filename: 'actions-runner-linux-x64-2.340.0.tar.gz',
    };
    const meanwhile = await ops['ci.release'](newer);

    assert.deepEqual(first, { version: null, pending: true, error: null });
    assert.deepEqual(meanwhile, { version: null, pending: true, error: null });
    assert.deepEqual(installs, [
      `https://github.com/actions/runner/releases/download/v${VERSION}/${release.filename}`,
    ]);

    hold.resolve(undefined);
    fetchHold = null;
    await fetching;

    // The older fetch ended without the newer version: this ask fetches it.
    const retried = await ops['ci.release'](newer);

    assert.equal(retried.pending, true);
    assert.equal(installs.length, 2);
    await fetching;

    const done = await ops['ci.release'](newer);

    assert.deepEqual(done, { version: '2.340.0', pending: false, error: null });
  });

  it('downloads and verifies the runner through the real install path', async () => {
    const source = join(dir, 'source');

    await mkdir(join(source, 'bin'), { recursive: true });
    await writeFile(join(source, 'bin', 'Runner.Listener'), '#!/bin/sh\n', {
      mode: 0o755,
    });
    execFileSync('tar', [
      '-czf',
      join(dir, 'runner.tar.gz'),
      '-C',
      source,
      '.',
    ]);

    const archive = await readFile(join(dir, 'runner.tar.gz'));
    /** @type {string[]} */
    const fetched = [];

    satDeps.host.installRunner = createGithubHost({
      fetch: async url => {
        fetched.push(String(url));

        return new Response(archive);
      },
    }).installRunner;

    const release = {
      version: VERSION,
      filename: `actions-runner-linux-x64-${VERSION}.tar.gz`,
      sha256: createHash('sha256').update(archive).digest('hex'),
    };

    await waitUntil(
      async () => {
        const answer = await ops['ci.release'](release);

        assert.equal(answer.error, null);

        return answer.version === VERSION;
      },
      { what: 'the runner in the cache' }
    );
    assert.deepEqual(fetched, [
      `https://github.com/actions/runner/releases/download/v${VERSION}/${release.filename}`,
    ]);
    await assertAccessible(
      join(
        cachePaths(runnerLayout(manifest).root).dir,
        VERSION,
        'bin',
        'Runner.Listener'
      ),
      true
    );

    const tampered = {
      version: '2.340.0',
      filename: 'actions-runner-linux-x64-2.340.0.tar.gz',
      sha256: '0'.repeat(64),
    };
    /** @type {any} */
    let refused = null;

    await waitUntil(
      async () => {
        refused = await ops['ci.release'](tampered);

        return refused.error !== null;
      },
      { what: 'the checksum refusal' }
    );
    assert.match(refused.error, /does not match GitHub's SHA-256/);
    assert.equal(refused.version, VERSION, 'the verified runner stays');
  });

  it('reports a long fetch failure cut to what the primary takes', async () => {
    const release = {
      version: VERSION,
      filename: `actions-runner-linux-x64-${VERSION}.tar.gz`,
      sha256: 'a'.repeat(64),
    };
    const failure = `No space left on device\n${'tar: x\n'.repeat(200)}`;
    satDeps.host.installRunner = async () => {
      throw new Error(failure);
    };

    await tunnel.call(SATELLITE, 'ci.release', release);
    const answer = await tunnel.call(SATELLITE, 'ci.release', release);

    assert.ok(answer.error.length <= 500);
    assert.match(
      answer.error,
      /^No space left.* … \(cut, \d+ more characters\)$/s
    );
  });

  it('keeps Claude and Codex pools off satellites', async () => {
    await assert.rejects(
      t.services.runners.addPool({
        node: SATELLITE,
        kind: 'claude',
        instances: 1,
      }),
      /claude pools run on the primary and members only: gpu-box is a satellite/
    );
  });
});
