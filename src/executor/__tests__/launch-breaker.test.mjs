import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { PROVIDER_IDS } from '#config/constants.mjs';
import { createPaths } from '#core/paths.mjs';
import {
  createExecutorHarness,
  createSourceRepo,
  FAKE_AGENT,
  waitForState,
} from '#test/executor.mjs';
import { useFixtureUmask } from '#test/host.mjs';
import { socketPath } from '#test/socket.mjs';
import { tempDirectory } from '#test/temp.mjs';
import { waitUntil } from '#test/wait.mjs';

import { LAUNCH_FAILURE_LIMIT } from '../constants.mjs';
import { noteFailedStart, noteWrapperEnd } from '../launch-breaker.mjs';
import {
  LAUNCHER_PATHNAME,
  spawnLauncher,
} from './fixtures/agent-launcher.mjs';

const SAID = 'EROFS: read-only file system, open /srv/jobs/j/pid';
const uid = process.getuid?.() ?? 0;

describe('a node on which jobs cannot start', () => {
  useFixtureUmask();

  it('stops leasing without using up attempts, and goes on once its check passes', async t => {
    const h = await createExecutorHarness({ isolated: true });
    // Keep provider discovery independent of the host's PATH.
    const missing = { command: join(h.paths.home, 'missing-agent') };
    await h.services.settings.update('providers', {
      codex: missing,
      opencode: missing,
      grok: missing,
      copilot: missing,
    });
    await h.services.settings.update('swarm', {
      memory: { pressureAvg10: 100 },
    });
    let broken = false;
    let launches = 0;
    // The real launcher, but while broken one that cannot write job folders.
    const server = createServer(connection => {
      if (!broken) {
        const child = spawnLauncher(
          connection,
          [LAUNCHER_PATHNAME, h.paths.home],
          'inherit',
          { detached: true }
        );
        child.once('spawn', () => connection.destroy());
        child.unref();
        return;
      }
      connection.on('error', () => {});
      connection.once('data', line => {
        const { op } = JSON.parse(String(line));
        launches += op === 'launch' ? 1 : 0;
        const found = {
          launch: { problem: SAID },
          check: { check: { problem: SAID, sandbox: null, missing: [] } },
        };
        const reply = { pid: process.pid, startTime: null, uid };
        connection.end(
          `${JSON.stringify({ ...reply, ...found[/** @type {'launch'} */ (op)] })}\n`
        );
      });
    });
    const socket = socketPath(h.paths.home, 'launch.sock');
    server.listen(socket);
    await once(server, 'listening');
    const source = await createSourceRepo();
    h.track(source);
    await h.services.projects.create({
      name: 'demo',
      sourceKind: 'path',
      source,
    });
    const umask = process.umask(0o007);
    const executor = h.executor({ isolation: { socket, uid } });
    t.after(async () => {
      await executor.stop();
      server.close();
      process.umask(umask);
      await h.cleanup();
    });
    await executor.start();
    broken = true;
    const job = await h.services.queue.enqueue(
      {
        project: 'demo',
        title: 'Blocked',
        prompt: 'x',
        provider: 'claude',
        maxAttempts: 1,
      },
      { by: 'test' }
    );
    // The node stops being ready before the last job is back in the queue.
    await waitUntil(async () => {
      await executor.poke();
      const { ready } = await executor.status();
      const { state } = await h.services.jobs.get(job.id);
      return !ready && state === 'queued';
    });

    const { notReady } = await executor.status();
    assert.match(String(notReady), /^3 jobs in a row could not start.*EROFS/);
    assert.equal(launches, LAUNCH_FAILURE_LIMIT);
    const waiting = await h.services.jobs.get(job.id);
    assert.equal(waiting.state, 'queued');
    for (let i = 0; i < 40; i++) {
      await executor.poke();
    }
    assert.equal(launches, LAUNCH_FAILURE_LIMIT, 'leased nothing more');
    const [alert, ...more] = h
      .eventsOf('alert')
      .filter(event => event.data.kind === 'executor.launch');
    assert.match(String(alert?.data.text), /No jobs start on .*EROFS/);
    assert.deepEqual(more, []);
    // What `vespiary doctor` asks for.
    const found = await executor.probe();
    assert.match(found.problems.join(), /cannot start a job: EROFS.*install/);

    broken = false;
    await waitUntil(async () => {
      await executor.poke();
      const { state } = await h.services.jobs.get(job.id);
      return state !== 'queued';
    });
    await waitForState(h.services, job.id, ['succeeded']);
    await waitUntil(() =>
      h
        .eventsOf('alert')
        .some(event => event.data.kind === 'executor.launch_works')
    );
    await h.services.settings.update(
      'providers',
      Object.fromEntries(
        PROVIDER_IDS.filter(id => id !== 'claude').map(id => [
          id,
          { enabled: false },
        ])
      )
    );
    const { problems, commands } = await executor.probe();
    // This host may have no bubblewrap.
    assert.deepEqual(
      problems.filter(problem => !problem.includes('review sandbox')),
      []
    );
    assert.deepEqual(commands, [FAKE_AGENT]);
  });
});

/** @returns {any} As much of a ready executor as the count needs */
const readyRuntime = () => ({
  flags: { ready: true, launchFailures: 0, failedStarts: new Set() },
  ctx: {
    nodeId: `n_${randomUUID()}`,
    config: { cluster: { nodeName: 'here' } },
    services: { eventsLog: { append: async () => {} } },
  },
  log: { info: () => {}, warn: () => {}, error: () => {} },
});

/**
 * @param {string} id - The job
 * @param {object} pid - What the daemon saw of its processes
 * @returns {any} An ended job
 */
const endedJob = (id, pid) => ({ id, pid, token: 'token', state: {} });

describe('what counts against a node', () => {
  it("is not one job's retries, but is every launch its setup stopped", async () => {
    const own = readyRuntime();
    for (let i = 0; i < LAUNCH_FAILURE_LIMIT; i++) {
      await noteFailedStart(own, SAID, 'j_bad');
    }
    assert.deepEqual([own.flags.launchFailures, own.flags.ready], [1, true]);
    await noteFailedStart(own, SAID, 'j_2');
    await noteFailedStart(own, SAID, 'j_3');
    assert.equal(own.flags.ready, false);

    const setup = readyRuntime();
    for (let i = 0; i < LAUNCH_FAILURE_LIMIT; i++) {
      await noteFailedStart(setup, SAID);
    }
    assert.equal(setup.flags.ready, false);
  });

  it('is a wrapper that left nothing, not one whose agent was seen', async t => {
    const temp = await tempDirectory('launch-breaker-');
    t.after(() => temp.remove());
    const runtime = readyRuntime();
    runtime.paths = createPaths(temp.path);
    await noteWrapperEnd(runtime, endedJob('j_1', { pid: 1 }), null);
    assert.equal(runtime.flags.launchFailures, 1);
    // Its agent ran, then removed its pid file and ended the wrapper.
    const seen = endedJob('j_2', { pid: 1, agentPid: 2 });
    await noteWrapperEnd(runtime, seen, null);
    assert.equal(runtime.flags.launchFailures, 0);
  });
});
