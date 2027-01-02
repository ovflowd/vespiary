import assert from 'node:assert/strict';
import {
  chmod,
  link,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { SECOND_MS } from '#core/constants.mjs';
import { createLogger } from '#core/logger.mjs';
import { assertAccessible } from '#runners/__tests__/paths.mjs';
import { createRunnerFiles } from '#runners/files.mjs';
import { ciUnit, runnerLayout } from '#runners/manifest.mjs';
import { createReconciler } from '#runners/reconciler.mjs';
import { watchRunners } from '#runners/watch.mjs';
import { createCiDriver } from '#test/ci-driver.mjs';
import { TEST_NODE_ID } from '#test/constants.mjs';
import { startFakeGithub } from '#test/fake-github.mjs';
import { createTestServices } from '#test/services.mjs';
import { waitUntil } from '#test/wait.mjs';

import { githubInstallOptions, githubManifest } from '../install.mjs';
import { captureEnvironment } from './environment.mjs';

/** @import { TestServices } from '#test/types.d.ts' */

const TOKEN = 'github_pat_11FAKEFAKEFAKE0123456789abcdefghijkl';

describe('GitHub Actions runner pools', () => {
  /** @type {TestServices} */
  let t;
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
  /** @type {any} */
  let ctx;
  /** @type {any} */
  let deps;
  /** @type {string[]} */
  let logs;
  /** @type {Set<number>} */
  let workers;
  /** @type {string[]} */
  let envModes;
  /** @type {string[]} */
  let envFiles;
  let free = 500 * 1024 ** 3;

  /** Prepare the fake installation, API and unit driver for each pool. */
  const preparePool = async () => {
    t = await createTestServices();
    dir = await mkdtemp(join(tmpdir(), 'vespiary-gha-'));
    control = join(dir, 'control');
    await mkdir(control);
    await t.services.nodes.register({
      id: TEST_NODE_ID,
      name: 'ci-box',
      role: 'standalone',
      version: '0.0.0',
      capabilities: ['runners'],
    });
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
    await mkdir(join(dir, 'home', 'runners', 'github'), { recursive: true });
    fake = await startFakeGithub();
    fake.repos['acme/api'] = { private: true, visibility: 'private' };
    driver = createCiDriver({ manifest, dir: control, now: t.clock.now });
    workers = new Set();
    envModes = [];
    envFiles = [];
    free = 500 * 1024 ** 3;
    logs = [];
    captureEnvironment(driver, manifest, envFiles, mode => envModes.push(mode));

    ctx = {
      services: t.services,
      nodeId: TEST_NODE_ID,
      log: createLogger({
        level: 'debug',
        destination: { write: (/** @type {string} */ line) => logs.push(line) },
      }),
      clock: t.clock,
      events: t.events,
      url: () => 'http://127.0.0.1:7700',
      isLeader: () => true,
      config: { cluster: { capacity: null } },
    };
    deps = {
      driver,
      probe: async () => ({ ok: false, body: null, error: 'none' }),
      files: createRunnerFiles(),
      readManifest: async () => manifest,
      github: { fetch, apiUrl: fake.url, now: t.clock.now },
      host: {
        diskFree: async () => free,
        workerAlive: async (/** @type {number} */ n) => workers.has(n),
        memoryOf: async () => 64 * 1024 ** 2,
        ensureRunner: async () => '2.339.1',
      },
    };
  };
  beforeEach(preparePool);

  afterEach(async () => {
    await driver.stopAll();
    await fake.close();
    await t.cleanup();
    await rm(dir, { recursive: true, force: true });
  });

  /**
   * Adds a GitHub pool and starts it.
   *
   * @param {Record<string, unknown>} [options] - Kind options
   * @param {number} [instances] - Slots
   * @returns {Promise<any>} The pool
   */
  const addRunning = async (options = {}, instances = 1) => {
    const pool = await t.services.runners.addPool({
      node: TEST_NODE_ID,
      kind: 'github',
      name: 'ci',
      instances,
      secret: JSON.stringify({ type: 'token', token: TOKEN }),
      options: { scope: 'repo:acme/api', ...options },
    });

    await t.services.runners.setDesired(pool.id, { desired: 'running' });

    return pool;
  };

  /**
   * One reconcile, after time passes for the runner list to be read again.
   *
   * @param {ReturnType<typeof createReconciler>} [reconciler] - Which
   * @param {number} [ms] - How long passes first
   * @returns {Promise<void>}
   */
  /** @type {ReturnType<typeof createReconciler>} */
  let current;
  const tick = async (reconciler = current, ms = 31 * SECOND_MS) => {
    t.clock.advance(ms);
    await reconciler.tick();
  };

  /**
   * A slot's status.
   *
   * @param {string} id - The pool
   * @param {number} [n] - The slot
   * @returns {Promise<any>} The status
   */
  const slot = async (id, n = 1) => {
    const slots = await t.services.runners.listSlots(id);

    return slots.find(item => item.n === n)?.status;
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
   * Waits until the fake runner of a slot is online on the fake API.
   *
   * @param {string} id - The pool
   * @returns {Promise<string>} The runner's name
   */
  const online = async id => {
    const status = await slot(id);
    await waitUntil(() => registered(status.runnerName)?.status === 'online', {
      what: 'the runner to come online',
    });

    return status.runnerName;
  };

  /**
   * Tells a fake runner what to do.
   *
   * @param {string} name - The runner's name
   * @param {object} value - The control
   * @returns {Promise<void>}
   */
  const tell = async (name, value) => {
    const file = join(control, `${name}.json`);
    // Written aside and renamed, so the fake runner never reads half a file.
    await writeFile(`${file}.tmp`, JSON.stringify(value));
    await rename(`${file}.tmp`, file);
  };

  beforeEach(() => {
    current = createReconciler(ctx, deps);
  });

  it('registers a JIT runner per slot, handing the config over in a 0600 file, never in argv', async () => {
    const pool = await addRunning();

    await tick();

    assert.equal(fake.count(/POST .*generate-jitconfig/), 1);
    const [body] = fake.jitBodies;
    assert.match(body.name, /^vsp-ci-box-[a-z0-9]{4}-1-[a-z0-9]{6}$/);
    assert.equal(body.runner_group_id, 1);
    assert.equal(body.work_folder, '_work');
    for (const label of [
      'self-hosted',
      'linux',
      'X64',
      'vespiary',
      'vespiary-node-ci-box',
    ]) {
      assert.ok(body.labels.includes(label), label);
    }
    assert.deepEqual(envModes, ['600']);
    assert.match(envFiles[0] ?? '', /^ACTIONS_RUNNER_INPUT_JITCONFIG=/);
    await assertAccessible(runnerLayout(manifest).ciEnv(1), false);

    const name = await online(pool.id);
    await tick();
    const idleSlot = await slot(pool.id);
    assert.equal(idleSlot.state, 'idle');
    const runningPool = await t.services.runners.getPool(pool.id);
    assert.equal(runningPool.status.state, 'running');

    const argvText = await readFile(join(control, `${name}.argv.json`), 'utf8');
    const argv = JSON.parse(argvText);
    assert.ok(argv.inputs.includes('ACTIONS_RUNNER_INPUT_JITCONFIG'));
    assert.equal(
      JSON.stringify(argv.argv).includes(fake.jitConfigs[0] ?? 'x'),
      false
    );

    const storedPool = await t.services.runners.getPool(pool.id);
    const storedSlots = await t.services.runners.listSlots(pool.id);
    // Neither the credential nor the JIT config is in the API's data, the
    // events, the audit log or the logs.
    const seen = JSON.stringify([storedPool, storedSlots, t.recorded, logs]);
    assert.equal(seen.includes(TOKEN), false);
    assert.equal(seen.includes(fake.jitConfigs[0] ?? 'x'), false);
    assert.ok(fake.calls.every(call => call.auth === `Bearer ${TOKEN}`));
  });

  it('asks GitHub nothing for a pool that a restore holds, until somebody starts it', async () => {
    const pool = await addRunning();
    await t.store.run(
      "UPDATE runner_pools SET desired = 'stopped', status = ? WHERE id = ?",
      ['{"held":true}', pool.id]
    );

    await tick();
    const held = fake.calls.length;
    await t.services.runners.setDesired(pool.id, { desired: 'running' });
    await tick();

    assert.equal(held, 0);
    assert.ok(fake.calls.length > 0);
  });

  it('registers with a git account instead of a credential of its own, and keeps the account while a pool uses it', async () => {
    const account = await t.services.git.createAccount({
      label: 'acme-ci',
      host: 'github.com',
      hostType: 'github',
      method: 'token',
      secret: TOKEN,
    });
    const pool = await t.services.runners.addPool({
      node: TEST_NODE_ID,
      kind: 'github',
      name: 'ci',
      instances: 1,
      options: { scope: 'repo:acme/api', account: account.id },
    });
    await t.services.runners.setDesired(pool.id, { desired: 'running' });

    await tick();

    assert.equal(fake.count(/POST .*generate-jitconfig/), 1);
    assert.ok(fake.calls.every(call => call.auth === `Bearer ${TOKEN}`));
    await assert.rejects(
      t.services.git.removeAccount(account.id),
      /used by runner pool\(s\) ci/
    );

    // A new secret on the account makes a new client.
    const rotated = 'github_pat_11ROTATEDROTATED0123456789abcdefghijk';
    await t.services.git.updateAccount(account.id, { secret: rotated });
    t.clock.advance(1);
    await tick();
    assert.ok(fake.calls.some(call => call.auth === `Bearer ${rotated}`));
  });

  it('runs one job, records it with a link it builds itself, then registers a fresh runner', async () => {
    const pool = await addRunning();
    await tick();
    const first = await online(pool.id);

    await tell(first, {
      job: { repo: 'acme/api', workflow: 'CI', runId: 77 },
    });
    await waitUntil(() => registered(first)?.busy === true, { what: 'busy' });
    await waitUntil(async () => {
      await tick();
      const observedSlot = await slot(pool.id);
      return observedSlot.state === 'busy';
    });
    const busy = await slot(pool.id);
    assert.equal(
      busy.job.url,
      'https://github.com/acme/api/actions/runs/77/attempts/1'
    );
    assert.equal(busy.job.workflow, 'CI');
    assert.equal(busy.memoryBytes, 64 * 1024 ** 2);

    await tell(first, {
      job: { repo: 'acme/api', runId: 77 },
      finish: true,
      exit: 0,
    });
    await driver.exited(1);
    await tick();

    const jobs = await t.services.kv.get('runners', `github-jobs:${pool.id}`);
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0].result, 'completed');
    assert.equal(jobs[0].runner, first);
    assert.equal(fake.count(/POST .*generate-jitconfig/), 2);
    const replacement = await slot(pool.id);
    const second = replacement.runnerName;
    assert.notEqual(second, first);
    assert.ok(driver.running.has(1));
  });

  it('keeps a job running across a daemon restart and adopts its runner', async () => {
    const pool = await addRunning();
    await tick();
    const name = await online(pool.id);
    await tell(name, { job: { repo: 'acme/api', runId: 5 } });
    await waitUntil(() => registered(name)?.busy === true, { what: 'busy' });
    await tick();

    // A new daemon: a fresh reconciler with nothing in memory.
    current = createReconciler(ctx, deps);
    await tick();
    await tick();
    const busySlot = await slot(pool.id);
    assert.equal(busySlot.state, 'busy');
    const activeSlot = await slot(pool.id);
    assert.equal(activeSlot.runnerName, name);
    assert.equal(fake.count(/POST .*generate-jitconfig/), 1);
    assert.equal(
      driver.calls.filter(call => call.startsWith('stop')).length,
      0
    );

    await tell(name, { job: { repo: 'acme/api', runId: 5 }, finish: true });
    await driver.exited(1);
    // The replacement is registered by a later pass, not necessarily the
    // first one after the exit.
    await waitUntil(
      async () => {
        await tick();
        return fake.count(/POST .*generate-jitconfig/) === 2;
      },
      { what: 'the replacement runner registered' }
    );
  });

  it('drains an idle runner by deleting its registration first, then stopping it', async () => {
    const pool = await addRunning();
    await tick();
    const name = await online(pool.id);
    await tick();

    await t.services.runners.setDesired(pool.id, { desired: 'drained' });
    await tick(current, 1 * SECOND_MS);
    assert.equal(fake.count(/DELETE .*\/actions\/runners\/\d+/), 1);
    const drainingSlot = await slot(pool.id);
    assert.equal(drainingSlot.state, 'draining');
    assert.equal(driver.calls.includes(`stop ${ciUnit(1)}`), false);

    await tick();
    assert.ok(driver.calls.includes(`stop ${ciUnit(1)}`));
    await driver.exited(1);
    await tick();
    const drainedPool = await t.services.runners.getPool(pool.id);
    assert.equal(drainedPool.status.state, 'drained');
    await assertAccessible(join(control, `${name}.cancelled`), false);
    assert.equal(fake.count(/POST .*generate-jitconfig/), 1);
  });

  it('never signals a busy runner while draining, and lets its job finish', async () => {
    const pool = await addRunning();
    await tick();
    const name = await online(pool.id);
    await tell(name, { job: { repo: 'acme/api', runId: 9 } });
    await waitUntil(() => registered(name)?.busy === true, { what: 'busy' });

    await t.services.runners.setDesired(pool.id, { desired: 'drained' });
    await tick();
    await tick();
    assert.equal(fake.count(/DELETE /), 0);
    assert.equal(
      driver.calls.some(call => call.startsWith('stop')),
      false
    );
    const busySlot = await slot(pool.id);
    assert.equal(busySlot.state, 'busy');

    await tell(name, { job: { repo: 'acme/api', runId: 9 }, finish: true });
    await driver.exited(1);
    await tick();
    await assertAccessible(join(control, `${name}.cancelled`), false);
    const disabledSlot = await slot(pool.id);
    assert.equal(disabledSlot.state, 'disabled');
    assert.equal(fake.count(/POST .*generate-jitconfig/), 1);
  });

  it('handles the drain race: a refused delete or a job that appears after it keeps the runner', async () => {
    const pool = await addRunning();
    await tick();
    const name = await online(pool.id);
    await tick();
    await t.services.runners.setDesired(pool.id, { desired: 'drained' });

    // GitHub refuses the delete: the runner may hold a job.
    fake.force({
      match: /^DELETE .*\/actions\/runners\/\d+$/,
      status: 422,
      body: { message: 'Job still running' },
    });
    await tick(current, 1 * SECOND_MS);
    const busySlot = await slot(pool.id);
    assert.equal(busySlot.state, 'busy');
    const registeredSlot = await slot(pool.id);
    assert.equal(registeredSlot.deregisteredAt ?? null, null);

    // The delete goes through, then a job shows up before the grace ends.
    await tick();
    const deregisteredSlot = await slot(pool.id);
    assert.ok(deregisteredSlot.deregisteredAt);
    workers.add(1);
    await tick();
    const lateJobSlot = await slot(pool.id);
    assert.equal(lateJobSlot.state, 'busy');
    assert.equal(
      driver.calls.some(call => call.startsWith('stop')),
      false
    );

    workers.delete(1);
    await tick();
    assert.ok(driver.calls.includes(`stop ${ciUnit(1)}`));
    await driver.exited(1);
    await assertAccessible(join(control, `${name}.cancelled`), false);
  });

  it('takes a slot out of service when its cleanup fails, repeats the warning, and retries on restart', async () => {
    const pool = await addRunning();
    await tick();
    const name = await online(pool.id);
    driver.failCleanup.add(1);
    await tell(name, { job: { repo: 'acme/api', runId: 1 } });
    await waitUntil(() => registered(name)?.busy === true, { what: 'busy' });
    await tick();
    await tell(name, { job: { repo: 'acme/api', runId: 1 }, finish: true });
    await driver.exited(1);
    await tick();
    await tick();

    const retiredSlot = await slot(pool.id);
    assert.equal(retiredSlot.state, 'out-of-service');
    const failedSlot = await slot(pool.id);
    assert.match(failedSlot.outOfService, /cleanup failed \(docker\)/);
    assert.equal(fake.count(/POST .*generate-jitconfig/), 1);
    const stored = await t.services.runners.getPool(pool.id);
    assert.ok(/** @type {any} */ (stored.status).problems.includes('cleanup'));

    await watchRunners(ctx);
    await watchRunners(ctx);
    const alerts = t.recorded.filter(
      event =>
        event.type === 'alert' && event.data?.kind === 'runner.github.cleanup'
    );
    assert.equal(alerts.length, 1);

    t.clock.advance(30 * 60 * SECOND_MS);
    await watchRunners(ctx);
    await watchRunners(ctx);
    assert.equal(
      t.recorded.filter(event => event.data?.kind === 'runner.github.cleanup')
        .length,
      2
    );

    driver.failCleanup.delete(1);
    await t.services.runners.setDesired(pool.id, { restart: true });
    await tick();
    assert.equal(fake.count(/POST .*generate-jitconfig/), 1);
    await tick();
    assert.equal(fake.count(/POST .*generate-jitconfig/), 2);
    assert.ok(driver.calls.includes(`reset-failed ${ciUnit(1)}`));
    await watchRunners(ctx);
    const recovery = t.recorded.find(
      event => event.data?.kind === 'runner.github.recovered'
    );
    assert.equal(recovery?.data.resolves, 'runner.github.cleanup');
  });

  it('retries missing cleanup with persisted backoff and requires a fresh success before minting', async () => {
    const pool = await addRunning();
    await tick();
    const name = await online(pool.id);
    await tell(name, { exit: 0 });
    await driver.exited(1);
    const record = runnerLayout(manifest).ciState(1);
    await rm(record);
    await tick();
    const fault = await slot(pool.id);
    assert.equal(fault.state, 'out-of-service');
    assert.equal(fault.cleanupRetryAt, t.clock.now() + 30 * SECOND_MS);

    driver.missingCleanup.add(1);
    await writeFile(record, `ok ${Math.floor(t.clock.now() / 1000)}\n`);
    await tick(current, 29 * SECOND_MS);
    assert.equal(envFiles.length, 1);
    const resumed = createReconciler(ctx, deps);
    await tick(resumed, SECOND_MS);
    assert.equal(envFiles[1], '');
    const retry = await slot(pool.id);
    assert.equal(retry.cleanupRetryAt, t.clock.now() + 60 * SECOND_MS);
    await tick(resumed, 59 * SECOND_MS);
    assert.equal(envFiles.length, 2);
    assert.equal(fake.jitBodies.length, 1);

    workers.add(1);
    await tick(resumed, SECOND_MS);
    assert.equal(envFiles.length, 2);
    workers.delete(1);
    driver.missingCleanup.delete(1);
    await tick(resumed, 120 * SECOND_MS);
    assert.equal(envFiles[2], '');
    assert.equal(fake.jitBodies.length, 1);
    await tick(resumed);
    assert.equal(fake.jitBodies.length, 2);
    const restored = await slot(pool.id);
    assert.equal(restored.outOfService, null);
    assert.equal(restored.cleanupRetryAt, null);
  });

  for (const entry of [
    'empty 0600 file',
    'pending credential',
    'wrong mode',
    'hard link',
    'symbolic link',
  ]) {
    it(`retries an interrupted cleanup dispatch with ${entry} at the start path`, async () => {
      const pool = await addRunning();
      await tick();
      const name = await online(pool.id);
      driver.failCleanup.add(1);
      await tell(name, { exit: 0 });
      await driver.exited(1);
      await tick();

      const file = runnerLayout(manifest).ciEnv(1);
      const target = join(dir, 'link-target');
      const body = entry === 'pending credential' ? 'pending' : '';

      if (entry === 'symbolic link' || entry === 'hard link') {
        await writeFile(target, '', { mode: 0o600 });
        const makeLink = entry === 'symbolic link' ? symlink : link;

        await makeLink(target, file);
      } else {
        await writeFile(file, body, {
          mode: entry === 'wrong mode' ? 0o400 : 0o600,
        });
      }
      const original = await lstat(file);
      const resumed = createReconciler(ctx, deps);

      await tick(resumed);
      driver.failCleanup.delete(1);
      await tick(resumed, 60 * SECOND_MS);

      if (entry === 'empty 0600 file') {
        assert.deepEqual(envFiles.slice(1), ['', '']);
        await assertAccessible(file, false);
        await tick(resumed);
        assert.equal(fake.jitBodies.length, 2);
      } else {
        assert.equal(envFiles.length, 1);
        const preserved = await lstat(file);
        assert.equal(preserved.ino, original.ino);
        if (entry === 'symbolic link') {
          const destination = await readlink(file);
          assert.equal(destination, target);
        }
        const remaining = await readFile(file, 'utf8');
        assert.equal(remaining, body);
        assert.equal(fake.jitBodies.length, 1);
      }
    });
  }

  it('leaves stopped slots alone when repairing older faults', async () => {
    const pool = await addRunning();
    await t.services.runners.recordSlotStatus(pool.id, 1, {
      state: 'out-of-service',
      outOfService: 'cleanup failed (docker)',
    });
    await t.services.runners.setDesired(pool.id, {
      slot: 1,
      desired: 'stopped',
    });
    await tick(current, 120 * SECOND_MS);
    assert.equal(envFiles.length, 0);
    await t.services.runners.setDesired(pool.id, {
      slot: 1,
      desired: 'running',
    });
    await tick();
    assert.deepEqual(envFiles, ['']);
    await tick();
    assert.equal(fake.jitBodies.length, 1);
  });

  it('caps cleanup backoff and lets each slot recover independently', async () => {
    const pool = await addRunning({}, 2);
    for (const n of [1, 2]) {
      await t.services.runners.recordSlotStatus(pool.id, n, {
        state: 'out-of-service',
        outOfService: 'cleanup failed (docker)',
      });
    }
    driver.failCleanup.add(1);
    await tick();
    await tick(current, 0);
    const healthy = await slot(pool.id, 2);
    assert.ok(healthy.runnerName);
    for (const delay of [60, 120, 240, 480, 900, 900]) {
      const failed = await slot(pool.id);
      assert.equal(failed.state, 'out-of-service');
      assert.equal(failed.cleanupRetryAt, t.clock.now() + delay * SECOND_MS);
      await tick(current, failed.cleanupRetryAt - t.clock.now());
    }
    assert.equal(fake.jitBodies.length, 1);
    driver.failCleanup.delete(1);
    await tick(current, 900 * SECOND_MS);
    await tick();
    assert.equal(fake.jitBodies.length, 2);
  });

  it('backs off on a rate limit, calling GitHub again only once retry-after passed', async () => {
    const pool = await addRunning();
    fake.force({
      match: /generate-jitconfig/,
      status: 429,
      headers: { 'retry-after': '120' },
      body: { message: 'secondary rate limit' },
    });

    await tick();
    const observedPool = await t.services.runners.getPool(pool.id);
    const status = /** @type {any} */ (observedPool.status);
    assert.equal(status.backoffUntil, t.clock.now() + 120 * SECOND_MS);
    assert.equal(driver.running.size, 0);

    const calls = fake.calls.length;
    await tick();
    await tick();
    assert.equal(fake.calls.length, calls);

    await tick(current, 60 * SECOND_MS);
    assert.equal(fake.count(/POST .*generate-jitconfig/), 2);
    assert.ok(driver.running.has(1));
  });

  it('backs off longer while a credential keeps failing, and alerts once', async () => {
    const pool = await addRunning();
    fake.force({
      match: /./,
      status: 401,
      body: { message: 'Bad credentials' },
      times: 1000,
    });

    /** @type {number[]} */
    const waits = [];
    let calls = 0;

    // Ten minutes of passes every 10 s, the default poll.
    for (let pass = 0; pass < 60; pass += 1) {
      const before = fake.calls.length;
      await tick(current, 10 * SECOND_MS);
      const polledPool = await t.services.runners.getPool(pool.id);
      const status = /** @type {any} */ (polledPool.status);

      if (fake.calls.length > before) {
        calls += 1;
        waits.push(status.backoffUntil - t.clock.now());
      }
      // Between calls the failure still stands.
      assert.ok(status.problems.includes('register'), `pass ${pass}`);
      assert.match(String(status.lastError), /Bad credentials|401/);
      await watchRunners(ctx);
    }

    assert.deepEqual(
      waits.slice(0, 4),
      [30, 60, 120, 240].map(seconds => seconds * SECOND_MS)
    );
    assert.ok(calls <= 6, `${calls} calls`);
    const register = t.recorded.filter(
      event => event.data?.kind === 'runner.github.register'
    );
    assert.equal(register.length, 1);
    assert.equal(
      t.recorded.some(event => event.data?.kind === 'runner.github.recovered'),
      false
    );
  });

  it('names the missing permission on a 403', async () => {
    const pool = await addRunning();
    fake.force({
      match: /generate-jitconfig/,
      status: 403,
      headers: { 'x-accepted-github-permissions': 'administration=write' },
      body: { message: 'Resource not accessible by personal access token' },
      times: 5,
    });

    await tick();
    const updatedPool = await t.services.runners.getPool(pool.id);
    const stored = /** @type {any} */ (updatedPool.status);
    assert.match(
      stored.lastError,
      /missing permission "Administration: write" \(repository\)/
    );
    assert.match(stored.lastError, /administration=write/);
    assert.ok(stored.problems.includes('register'));
    assert.equal(stored.lastError.includes(TOKEN), false);

    await watchRunners(ctx);
    assert.ok(
      t.recorded.some(event => event.data?.kind === 'runner.github.register')
    );
  });

  it('refuses public repositories unless allowed, and drains idle runners when one turns public', async () => {
    fake.repos['acme/api'] = { private: false, visibility: 'public' };
    const pool = await addRunning();

    await tick();
    const initialPool = await t.services.runners.getPool(pool.id);
    let stored = /** @type {any} */ (initialPool.status);
    assert.equal(stored.state, 'blocked');
    assert.match(stored.lastError, /acme\/api is public/);
    assert.equal(fake.count(/generate-jitconfig/), 0);

    await t.services.runners.updatePool(pool.id, {
      options: { allowPublic: true },
    });
    await tick();
    assert.equal(fake.count(/generate-jitconfig/), 1);
    const warned = await t.services.runners.getPool(pool.id);
    assert.ok(
      /** @type {any} */ (warned.status).warnings.some(
        (/** @type {string} */ text) => /allowPublic/.test(text)
      )
    );

    // Private again with no override, then public: the check runs again
    // every five minutes and removes the idle runner.
    await t.services.runners.updatePool(pool.id, {
      options: { allowPublic: false },
    });
    fake.repos['acme/api'] = { private: true, visibility: 'private' };
    await online(pool.id);
    await tick();
    fake.repos['acme/api'] = { private: false, visibility: 'public' };
    await tick(current, 5 * 60 * SECOND_MS);
    const recoveredPool = await t.services.runners.getPool(pool.id);
    stored = /** @type {any} */ (recoveredPool.status);
    assert.ok(stored.problems.includes('visibility'));
    assert.equal(fake.count(/DELETE .*\/actions\/runners\/\d+/), 1);
    await tick();
    assert.ok(driver.calls.includes(`stop ${ciUnit(1)}`));
  });

  it('refuses an organization runner group that admits public repositories', async () => {
    fake.groups = [{ id: 7, name: 'ci', allows_public_repositories: true }];
    const pool = await addRunning({ scope: 'org:acme', group: 'ci' });

    await tick();
    const observedPool = await t.services.runners.getPool(pool.id);
    const stored = /** @type {any} */ (observedPool.status);
    assert.equal(stored.state, 'blocked');
    assert.match(
      stored.lastError,
      /runner group ci of acme admits public repositories/
    );

    fake.groups = [{ id: 7, name: 'ci', allows_public_repositories: false }];
    await tick(current, 5 * 60 * SECOND_MS);
    assert.equal(fake.jitBodies[0].runner_group_id, 7);
  });

  it('backs a slot off after a fast exit', async () => {
    const pool = await addRunning();
    await tick();
    const name = await online(pool.id);
    await tell(name, { exit: 1 });
    await driver.exited(1);

    await tick(current, 1 * SECOND_MS);
    const status = await slot(pool.id);
    assert.equal(status.state, 'backoff');
    assert.equal(status.exitCode, 1);
    assert.equal(status.fastExits, 1);
    assert.equal(fake.count(/generate-jitconfig/), 1);

    await tick();
    assert.equal(fake.count(/generate-jitconfig/), 2);
  });

  it('removes only stale registrations it created', async () => {
    const pool = await addRunning({}, 1);
    await tick();
    const activeSlot = await slot(pool.id);
    const name = activeSlot.runnerName;
    const prefix = name.replace(/1-[a-z0-9]{6}$/, '');
    fake.runners.set(5, {
      id: 5,
      name: `${prefix}2-abcdef`,
      status: 'offline',
      busy: false,
      labels: [],
      scope: '/repos/acme/api',
    });
    fake.runners.set(6, {
      id: 6,
      name: 'someone-elses-runner',
      status: 'online',
      busy: false,
      labels: [],
      scope: '/repos/acme/api',
    });

    await tick();
    assert.equal(fake.runners.has(5), false);
    assert.equal(fake.runners.has(6), true);
    assert.ok(registered(name));
  });

  it('cancels a job past its timeout and records it', async () => {
    const pool = await addRunning({ jobTimeoutMin: 1 });
    await tick();
    const name = await online(pool.id);
    await tell(name, { job: { repo: 'acme/api', runId: 3 } });
    await waitUntil(() => registered(name)?.busy === true, { what: 'busy' });
    await tick();
    await tick(current, 2 * 60 * SECOND_MS);
    await driver.exited(1);
    await assertAccessible(join(control, `${name}.cancelled`), true);

    await tick();
    const jobs = await t.services.kv.get('runners', `github-jobs:${pool.id}`);
    assert.equal(jobs[0].result, 'cancelled');
    assert.equal(jobs[0].cancelledBy, 'timeout');
  });

  it('times a job from its Runner.Worker, so a forged completed hook does not stop the clock', async () => {
    const pool = await addRunning({ jobTimeoutMin: 1 });
    await tick();
    const name = await online(pool.id);
    await tell(name, { job: { repo: 'acme/api', runId: 3 } });
    await waitUntil(() => registered(name)?.busy === true, { what: 'busy' });
    workers.add(1);
    await tick();
    await writeFile(
      join(runnerLayout(manifest).ciDir, 'events', '1', '0-completed.json'),
      JSON.stringify({ phase: 'completed', at: 1 })
    );
    await tick();
    const forged = await slot(pool.id);
    assert.equal(forged.state, 'busy');

    await tick(current, 2 * 60 * SECOND_MS);
    await driver.exited(1);
    await assertAccessible(join(control, `${name}.cancelled`), true);
  });

  it('keeps reading hook files past ones the job made unreadable', async () => {
    const pool = await addRunning();
    await tick();
    const name = await online(pool.id);
    const events = join(runnerLayout(manifest).ciDir, 'events', '1');
    await writeFile(join(events, '0-locked.json'), '{}', { mode: 0o000 });
    await mkdir(join(events, '0-dir', 'inner'), { recursive: true });
    await chmod(join(events, '0-dir'), 0o500);
    await tell(name, { job: { repo: 'acme/api', runId: 8 } });
    try {
      // The runner is busy a moment before it writes down which job it has.
      await waitUntil(
        async () => {
          await tick();
          const status = await slot(pool.id);
          return status.state === 'busy' && status.job?.runId === 8;
        },
        { what: 'the job in the slot' }
      );
    } finally {
      // A folder that stays locked cannot be removed after the tests.
      await chmod(join(events, '0-dir'), 0o700);
    }
  });

  it("applies the install's limits, or the pool's, to the unit and the slot user's slice at every start", async () => {
    const pool = await addRunning();
    await tick();
    const uid = manifest.github?.slots[0]?.uid;
    for (const unit of [ciUnit(1), `user-${uid}.slice`]) {
      assert.ok(
        driver.calls.includes(
          `set-property ${unit} MemoryMax=4G CPUQuota=200%`
        ),
        unit
      );
    }

    await t.services.runners.updatePool(pool.id, { options: { memory: '2G' } });
    const name = await online(pool.id);
    await tell(name, { exit: 0 });
    await driver.exited(1);
    await tick();
    await tick();
    for (const unit of [ciUnit(1), `user-${uid}.slice`]) {
      assert.ok(
        driver.calls.includes(
          `set-property ${unit} MemoryMax=2G CPUQuota=200%`
        ),
        unit
      );
    }
  });

  it('drains a persistent runner only once a runner list shows its registration, deleting it first', async () => {
    /** @type {string[]} */
    const calls = [];
    let active = false;
    deps.driver = {
      async show(/** @type {string[]} */ units) {
        return new Map(
          units.map(unit => [
            unit,
            {
              activeState: active && unit === ciUnit(1) ? 'active' : 'inactive',
              subState: 'running',
              mainPid: 0,
              result: 'success',
            },
          ])
        );
      },
      async start(/** @type {string} */ unit) {
        calls.push(`start ${unit}`);
        active = true;
      },
      async stop(/** @type {string} */ unit) {
        calls.push(`stop ${unit}`);
        active = false;
      },
      async restart() {},
      async resetFailed() {},
      async setProperties() {},
    };
    current = createReconciler(ctx, deps);
    const pool = await addRunning({ persistent: true });
    await tick();
    const { runnerName } = await slot(pool.id);
    fake.runners.set(77, {
      id: 77,
      name: runnerName,
      status: 'online',
      busy: false,
      labels: [],
      scope: '/repos/acme/api',
    });
    await t.services.runners.setDesired(pool.id, { desired: 'drained' });
    fake.force({
      match: /^GET .*\/actions\/runners\b/,
      status: 502,
      body: { message: 'Bad gateway' },
    });

    await tick(current, SECOND_MS);
    await tick(current, 16 * SECOND_MS);
    assert.deepEqual(calls, [`start ${ciUnit(1)}`]);
    assert.equal(fake.count(/DELETE .*\/77$/), 0);

    await tick(current, 5 * 60 * SECOND_MS);
    assert.equal(fake.count(/DELETE .*\/77$/), 1);
    assert.deepEqual(calls, [`start ${ciUnit(1)}`]);

    await tick(current, 16 * SECOND_MS);
    assert.deepEqual(calls, [`start ${ciUnit(1)}`, `stop ${ciUnit(1)}`]);
  });

  it('counts registrations left on GitHub, and rm refuses while any is', async () => {
    const pool = await addRunning();
    await tick();
    const name = await online(pool.id);
    const prefix = name.replace(/1-[a-z0-9]{6}$/, '');
    fake.runners.set(90, {
      id: 90,
      name: `${prefix}2-zzzzzz`,
      status: 'online',
      busy: true,
      labels: [],
      scope: '/repos/acme/api',
    });
    await t.services.runners.setDesired(pool.id, { desired: 'stopped' });
    await tick();
    await driver.exited(1);
    await tick();
    const stoppedPool = await t.services.runners.getPool(pool.id);
    const stopped = /** @type {any} */ (stoppedPool.status);
    assert.equal(stopped.state, 'stopped');
    assert.equal(stopped.registrations, 1);
    await assert.rejects(
      t.services.runners.removePool(pool.id),
      /1 registration\(s\) on GitHub/
    );
    // Runners registered under the old scope would keep serving it.
    await assert.rejects(
      t.services.runners.updatePool(pool.id, {
        options: { scope: 'repo:acme/web' },
      }),
      /before changing its scope .*1 registration\(s\) left/
    );

    fake.runners.set(90, {
      .../** @type {any} */ (fake.runners.get(90)),
      busy: false,
    });
    await tick();
    await tick();
    const polledPool = await t.services.runners.getPool(pool.id);
    assert.equal(polledPool.status.registrations, 0);
    const moved = await t.services.runners.updatePool(pool.id, {
      options: { scope: 'repo:acme/web', group: 'CI' },
    });
    assert.equal(moved.options.scope, 'repo:acme/web');
    await t.services.runners.removePool(pool.id);
  });

  it('refuses to change the scope or group of a running GitHub pool', async () => {
    const pool = await addRunning();
    await tick();
    await assert.rejects(
      t.services.runners.updatePool(pool.id, { options: { group: 'CI' } }),
      /stop runner pool ci .*before changing its group/
    );
    const labelled = await t.services.runners.updatePool(pool.id, {
      options: { labels: ['gpu'] },
    });
    assert.deepEqual(labelled.options.labels, ['gpu']);
  });

  it('starts no runner below the disk floor or without room on a node that runs agents', async () => {
    const pool = await addRunning({ diskFloorGb: 10 });
    free = 1024 ** 3;
    await tick();
    assert.equal(fake.count(/generate-jitconfig/), 0);
    const unhealthyPool = await t.services.runners.getPool(pool.id);
    assert.ok(
      /** @type {any} */ (unhealthyPool.status).problems.includes('disk')
    );

    free = 500 * 1024 ** 3;
    await t.services.nodes.setCapabilities(
      TEST_NODE_ID,
      { enable: ['agents'], disable: [] },
      { by: 'test' }
    );
    ctx.config = { cluster: { capacity: 0 } };
    await tick();
    assert.equal(fake.count(/generate-jitconfig/), 0);

    ctx.config = { cluster: { capacity: 2 } };
    await tick();
    assert.equal(fake.count(/generate-jitconfig/), 1);
    await online(pool.id);
    await tick();
    const slotsInUse = await t.services.runners.slotsInUse(TEST_NODE_ID);
    assert.equal(slotsInUse, 1);
  });

  for (const persistent of [true, false]) {
    it(`masks startup echoes for persistent=${persistent}`, async () => {
      const pool = await addRunning({ persistent });
      driver.start = async () => {
        throw new Error(
          `start failed with ${persistent ? 'AREGISTRATIONTOKENFAKE0001' : fake.jitConfigs[0]}`
        );
      };
      await tick();
      const failed = await slot(pool.id);
      assert.match(failed.lastError, /start failed/);
      const secret = persistent
        ? 'AREGISTRATIONTOKENFAKE0001'
        : String(fake.jitConfigs[0]);
      assert.equal(JSON.stringify([logs, failed]).includes(secret), false);
    });
  }

  it('registers a persistent runner with a registration token, never in the listener', async () => {
    await addRunning({ persistent: true });
    await tick();

    assert.equal(fake.count(/POST .*registration-token/), 1);
    assert.equal(fake.count(/generate-jitconfig/), 0);
    const env = envFiles[0] ?? '';
    assert.match(env, /^VESPIARY_CI_PERSISTENT=1$/m);
    assert.match(
      env,
      /^ACTIONS_RUNNER_INPUT_URL=https:\/\/github.com\/acme\/api$/m
    );
    assert.match(
      env,
      /^ACTIONS_RUNNER_INPUT_TOKEN=AREGISTRATIONTOKENFAKE0001$/m
    );
  });

  it('reports a pool without credential or install as down or not installed', async () => {
    const pool = await t.services.runners.addPool({
      node: TEST_NODE_ID,
      kind: 'github',
      name: 'bare',
      instances: 1,
      options: { scope: 'repo:acme/api' },
    });
    await t.services.runners.setDesired(pool.id, { desired: 'running' });
    await tick();
    const initialPool = await t.services.runners.getPool(pool.id);
    let stored = /** @type {any} */ (initialPool.status);
    assert.match(stored.lastError, /no GitHub credential/);
    assert.equal(fake.calls.length, 0);

    const { github: _github, ...claudeOnly } = manifest;
    deps.readManifest = async () => ({ ...claudeOnly, kinds: [] });
    current = createReconciler(ctx, deps);
    await tick();
    const updatedPool = await t.services.runners.getPool(pool.id);
    stored = updatedPool.status;
    assert.equal(stored.state, 'not-installed');
  });
});
