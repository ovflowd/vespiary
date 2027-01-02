import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { HOUR_MS } from '#core/constants.mjs';
import { SYSTEM_PATH } from '#test/constants.mjs';
import { createProject } from '#test/services.mjs';
import { waitUntil } from '#test/wait.mjs';

import { CLAIM_PREFIX } from '../constants.mjs';
import { createOrchestratorModule } from '../index.mjs';
import { queuedMessages } from '../message-queue.mjs';
import { trackTmuxSessions } from './delivery-helpers.mjs';
import {
  createFakeProvider,
  createHarness,
  settle,
} from './fixtures/fakes.mjs';

/** @import { Orchestrator } from '../controller.mjs' */

/** @import { createFakeTmux } from "./fixtures/fakes.mjs" */
/** @typedef {Awaited<ReturnType<typeof createHarness>>} Harness */
/** @typedef {ReturnType<typeof createFakeTmux>} FakeTmux */

const LIMITED_PANE = [
  '> check the queue',
  "  ⎿  You've hit your weekly limit · resets Jan 3, 12am (UTC)",
  '',
  '> ',
].join('\n');

/**
 * Two orchestrators, `main` and `second`, on one fake provider, each in its
 * own fake tmux session, driven by hand.
 *
 * @returns {Promise<{h: Awaited<ReturnType<typeof createHarness>>, module:
 * ReturnType<typeof createOrchestratorModule>, provider: ReturnType<typeof
 * createFakeProvider>, sessions: Map<string, FakeTmux>, controller: (id:
 * string) => Orchestrator, tmuxOf: (id: string) => FakeTmux, tickAll: () =>
 * Promise<void>, holders: () => Promise<string[]>, pendingOf: (id: string) =>
 * Promise<number>, listeners: number, close: () => Promise<void>}>}
 */
const createFleetHarness = async () => {
  const h = await createHarness();
  /** @type {Map<string, FakeTmux>} */
  const sessions = new Map();
  const provider = createFakeProvider();
  await h.services.settings.update('orchestrator', {
    instances: [{ id: 'second', provider: 'claude' }],
  });
  const module = createOrchestratorModule({
    createTmux: trackTmuxSessions(sessions),
    getProvider: () => provider,
    sleep: async () => {},
    tickMs: 0,
    wakeDebounceMs: 0,
    env: { PATH: SYSTEM_PATH, HOME: '/home/test' },
    nodePath: '/usr/bin/node',
  });
  const listeners = h.events.listenerCount();
  await module.start?.(h.ctx);
  const fleet = module.fleet();
  assert.ok(fleet);
  /**
   * @param {string} id
   * @returns {Orchestrator}
   */
  const controller = id => {
    const found = fleet.get(id);
    assert.ok(found, `orchestrator ${id} runs`);
    return found;
  };
  /**
   * @param {string} id
   * @returns {FakeTmux}
   */
  const tmuxOf = id => /** @type {FakeTmux} */ (controller(id).tmux);
  const tickAll = async () => {
    await controller('main').tick();
    await controller('second').tick();
  };
  /**
   * The holder of each request's claim.
   *
   * @returns {Promise<string[]>}
   */
  const holders = async () => {
    const leases = await h.services.leases.list(`${CLAIM_PREFIX}request:`);
    return leases.map(lease => lease.holder).toSorted();
  };
  /**
   * @param {string} id
   * @returns {Promise<number>}
   */
  const pendingOf = async id => {
    const status = await controller(id).status();
    return status.pending.requests;
  };
  return {
    h,
    /** The event listeners before the orchestrators started. */
    listeners,
    module,
    provider,
    sessions,
    controller,
    tmuxOf,
    tickAll,
    holders,
    pendingOf,
    async close() {
      await module.stop?.();
      await h.close();
    },
  };
};

/**
 * How many times Enter was pressed in a session.
 *
 * @param {FakeTmux} tmux - The session
 * @returns {number} The count
 */
const enters = tmux =>
  tmux.typed.filter(entry => Array.isArray(entry) && entry.includes('Enter'))
    .length;

/**
 * The notices about a change of orchestrators typed into a session.
 *
 * @param {FakeTmux} tmux - The session
 * @returns {string[]} The notices
 */
const notices = tmux =>
  tmux.typed
    .map(entry => {
      if (typeof entry === 'string') {
        return entry;
      }

      return Array.isArray(entry) ? '' : entry.paste;
    })
    .filter(text => text.includes('orchestrators changed'));

/** @typedef {Awaited<ReturnType<typeof createFleetHarness>>} FleetHarness */

/**
 * @param {FleetHarness} f
 * @param {string[]} expected
 */
const expectHolders = async (f, expected) => {
  const holders = await f.holders();
  assert.deepEqual(holders, expected);
};

/**
 * @param {FleetHarness} f
 * @param {string} id
 * @param {number} count
 */
const expectPending = async (f, id, count) => {
  const pending = await f.pendingOf(id);
  assert.equal(pending, count);
};

/** @param {Harness} h */
const postRequests = async (h, count = 4) => {
  for (let index = 0; index < count; index += 1) {
    await h.services.requests.post({
      text: `question ${index}`,
      source: 'mcp',
      fromLabel: 'worker',
    });
  }
};

describe('several orchestrators', () => {
  /** @type {FleetHarness} */
  let f;
  beforeEach(async () => {
    f = await createFleetHarness();
    await f.tickAll();
  });
  afterEach(async () => {
    await f.close();
  });

  it('offers parked jobs once to one session without quoting failure text', async () => {
    const { services, clock, nodeId } = f.h;
    const project = await createProject(services);
    await services.queue.enqueue(
      { project: project.name, title: 'job', prompt: 'p', maxAttempts: 1 },
      { by: 'test' }
    );
    const job = await services.queue.lease({ nodeId });
    assert.ok(job);
    await services.queue.fail(job.id, job.leaseToken, {
      error: 'network failure with arbitrary output',
    });
    clock.advance(6 * HOUR_MS);
    await services.nodes.register({
      id: nodeId,
      name: 'Worker',
      role: 'member',
      version: '1',
    });
    const fleet = f.module.fleet();
    assert.ok(fleet);
    await fleet.considerParked();
    await fleet.considerParked();
    const messages = [];
    for (const controller of fleet.all()) {
      const pending = await queuedMessages(controller.runtime);
      messages.push(...pending);
    }
    assert.equal(messages.length, 1);
    assert.ok(messages[0].line.includes(job.id));
    assert.match(messages[0].line, /queue_resume/);
    assert.doesNotMatch(messages[0].line, /arbitrary output/);
  });

  it('runs each in its own session, folder and token', async () => {
    assert.equal(f.tmuxOf('main').sessions.length, 1);
    assert.equal(f.tmuxOf('second').sessions.length, 1);
    assert.equal(f.tmuxOf('second').session, 'vespiary-orchestrator-second');
    assert.equal(f.tmuxOf('main').sessions[0]?.cwd, f.h.paths.orchestrator);
    assert.equal(
      f.tmuxOf('second').sessions[0]?.cwd,
      join(f.h.paths.home, 'orchestrators', 'second')
    );
    const labels = [];
    for (const build of f.provider.builds) {
      const token = await f.h.services.tokens.verify(String(build.mcp?.token));
      labels.push(token?.label);
    }
    assert.deepEqual(labels.toSorted(), [
      'orchestrator',
      'orchestrator:second',
    ]);
    const instructions = await readFile(
      join(f.h.paths.home, 'orchestrators', 'second', 'CLAUDE.md'),
      'utf8'
    );
    assert.match(instructions, /You are orchestrator `second`\. `main` runs/);
    const single = await readFile(
      join(f.h.paths.orchestrator, 'CLAUDE.md'),
      'utf8'
    );
    assert.match(single, /You are orchestrator `main`/);
  });

  it('splits requests so each is handled by exactly one', async () => {
    await postRequests(f.h);
    await f.tickAll();
    await f.tickAll();
    await expectHolders(f, ['main', 'main', 'second', 'second']);
    await expectPending(f, 'main', 2);
    await expectPending(f, 'second', 2);
  });

  it('routes new requests by what each holds now, not what it was ever given', async () => {
    await postRequests(f.h);
    await f.tickAll();
    const leases = await f.h.services.leases.list(`${CLAIM_PREFIX}request:`);
    for (const lease of leases.filter(item => item.holder === 'second')) {
      const id = lease.name.slice(`${CLAIM_PREFIX}request:`.length);
      await f.h.services.requests.reply(id, 'done', { by: 'test' });
    }
    await f.tickAll();
    await expectPending(f, 'second', 0);
    await postRequests(f.h, 2);
    await f.tickAll();
    await expectPending(f, 'main', 2);
    await expectPending(f, 'second', 2);
  });

  it("types an owner's chat message into one session only", async () => {
    const owner = await f.h.services.people.create({
      name: 'Alice',
      roles: ['owner'],
    });
    await f.h.services.requests.post({
      text: 'queue the docs fix',
      source: 'chat',
      fromLabel: 'Alice',
      personId: owner.id,
      chatKind: 'dm',
    });
    await waitUntil(
      () => enters(f.tmuxOf('main')) + enters(f.tmuxOf('second')) === 1,
      { what: "the owner's line" }
    );
    await settle();
    assert.equal(enters(f.tmuxOf('main')) + enters(f.tmuxOf('second')), 1);
  });

  it('hands the share of one paused on a usage limit to the other', async () => {
    await postRequests(f.h);
    await f.tickAll();
    f.tmuxOf('main').state.pane = LIMITED_PANE;
    await f.tickAll();
    await f.tickAll();
    const main = await f.controller('main').status();
    assert.ok(main.usageLimited, 'main is paused');
    await expectHolders(f, ['second', 'second', 'second', 'second']);
    await expectPending(f, 'second', 4);
    await expectPending(f, 'main', 0);
    const handoffs = f.h.recorded.filter(
      event => event.type === 'orchestrator.handoff'
    );
    assert.equal(handoffs.length, 2);
    const notYet = await f.h.services.kv.get('orchestrator', 'usageLimited');
    assert.equal(
      notYet,
      undefined,
      'no chat auto-reply while another orchestrator works'
    );

    f.tmuxOf('second').state.pane = LIMITED_PANE;
    await f.tickAll();
    const shared = await f.h.services.kv.get('orchestrator', 'usageLimited');
    assert.equal(shared?.resetsAt, main.usageLimited?.resetsAt);
  });

  it('hands the share of one that crashed to the other', async () => {
    await postRequests(f.h);
    await f.tickAll();
    const second = f.tmuxOf('second');
    second.state.dead = true;
    second.state.exitStatus = 1;
    await f.controller('second').tick();
    const crashed = await f.controller('second').status();
    assert.equal(crashed.state, 'failed');
    await f.controller('main').tick();
    await expectHolders(f, ['main', 'main', 'main', 'main']);
    await expectPending(f, 'main', 4);
  });

  it('lists in the resume prompt only the finished jobs it handles', async () => {
    const project = await createProject(f.h.services);
    /** @type {string[]} */
    const jobs = [];
    for (const actor of ['orchestrator', 'orchestrator:second']) {
      const job = await f.h.services.queue.enqueue(
        { project: project.name, title: actor, prompt: 'x' },
        { by: `token:${actor}` }
      );
      const leased = await f.h.services.queue.lease({ nodeId: f.h.nodeId });
      assert.equal(leased?.id, job.id);
      await f.h.services.queue.markRunning(job.id, leased.leaseToken, {
        pid: 1,
      });
      await f.h.services.queue.complete(job.id, leased.leaseToken, {});
      jobs.push(job.id);
    }
    await f.tickAll();
    for (const [index, id] of ['main', 'second'].entries()) {
      await f.controller(id).restart({ by: 'test' });
      const prompt = String(f.provider.builds.at(-1)?.initialPrompt);
      const finished = prompt
        .split('\n\n')
        .find(part => part.startsWith('Finished jobs'));
      assert.match(
        String(finished),
        new RegExp(
          `^Finished jobs not acknowledged \\(1\\):\n  - ${jobs[index]} `
        )
      );
    }
  });

  it('forgets the claim of a closed request', async () => {
    await postRequests(f.h, 2);
    await f.tickAll();
    const [request] = await f.h.services.requests.listOpen();
    assert.ok(request);
    await f.h.services.requests.close(request.id, { by: 'test' });
    await waitUntil(
      async () => {
        const left = await f.holders();
        return left.length === 1;
      },
      { what: 'the claim released' }
    );
  });

  it('tells running sessions when the orchestrators beside them change', async () => {
    await f.h.services.settings.update('orchestrator', {
      instances: [
        { id: 'second', provider: 'claude' },
        { id: 'third', provider: 'claude' },
      ],
    });
    await waitUntil(() => notices(f.tmuxOf('main')).length === 1, {
      what: 'the notice to main',
    });
    await waitUntil(() => notices(f.tmuxOf('second')).length === 1, {
      what: 'the notice to second',
    });
    assert.match(
      String(notices(f.tmuxOf('main'))[0]),
      /second, third now run beside you/
    );
    await f.h.services.settings.update('orchestrator', {
      routing: 'round-robin',
    });
    await settle();
    assert.equal(
      notices(f.tmuxOf('main')).length,
      1,
      'no notice while the orchestrators stay the same'
    );
  });

  it('stops and kills the session of an orchestrator removed from the settings', async () => {
    await f.h.services.settings.update('orchestrator', { instances: [] });
    await waitUntil(() => f.module.fleet()?.get('second') === null, {
      what: 'second removed',
    });
    const tmux = f.sessions.get('vespiary-orchestrator-second');
    await waitUntil(() => tmux?.state.alive === false, {
      what: 'the session of second killed',
    });
    await f.h.services.settings.update('orchestrator', {
      instances: [{ id: 'third', provider: 'claude' }],
    });
    await waitUntil(() => f.module.fleet()?.get('third') !== null, {
      what: 'third added',
    });
  });

  it('stops the others when one fails to stop, and reports the failure', async () => {
    // Off the leader, stopping ends the tmux sessions too.
    f.h.leader.value = false;
    f.controller('main').stopCurrent = async () => {
      throw new Error('main cannot stop');
    };
    const second = f.controller('second');
    const tmux = f.tmuxOf('second');
    await assert.rejects(async () => f.module.stop?.(), /main cannot stop/);
    assert.equal(second.runtime.active, false);
    assert.equal(tmux.state.alive, false);
  });

  for (const { during, block } of [
    {
      during: 'before the new one exists',
      /** @param {Promise<void>} released */
      block(released) {
        const tmux = f.tmuxOf('second');
        const kill = tmux.killSession;
        tmux.killSession = async () => {
          await released;
          await kill();
        };
      },
    },
    {
      during: 'while the new one starts',
      /** @param {Promise<void>} released */
      block(released) {
        const { kv } = f.h.services;
        const get = kv.get.bind(kv);
        kv.get = async (namespace, key) => {
          if (namespace === 'orchestrator:third' && key === 'guard') {
            await released;
          }
          return get(namespace, key);
        };
      },
    },
  ]) {
    it(`stops an orchestrator that a settings change still adds (${during})`, async () => {
      const fleet = f.module.fleet();
      assert.ok(fleet);
      const main = f.controller('main');
      const { promise, resolve } = Promise.withResolvers();
      block(/** @type {Promise<void>} */ (promise));
      await f.h.services.settings.update('orchestrator', {
        instances: [{ id: 'third', provider: 'claude' }],
      });
      await waitUntil(() => fleet.get('second') === null, {
        what: 'the settings change to begin',
      });
      await settle();
      const stopped = f.module.stop?.();
      await settle();
      const waiting = main.runtime.active;
      // Released before any assertion: the change holds a session lock.
      resolve(undefined);
      await stopped;
      await settle();
      assert.ok(f.sessions.has('vespiary-orchestrator-third'), 'third started');
      assert.deepEqual(fleet.coordinator.ids(), []);
      assert.equal(f.h.events.listenerCount(), f.listeners, 'none left over');
      assert.equal(waiting, false, 'main does not wait for the change');
    });
  }
});
