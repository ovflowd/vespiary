import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { DAY_MS, HOUR_MS, MINUTE_MS } from '#core/constants.mjs';
import { createLogger } from '#core/logger.mjs';
import { by, finish, head, setup } from '#test/review.mjs';
import { createProject, createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';
import { waitUntil } from '#test/wait.mjs';

import { createAlertsModule } from '../alert-watch.mjs';

/** @import { Logger } from 'pino' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { TestServices } from '#test/types.d.ts' */
/** @import { VespiaryEvent } from '#core/types.d.ts' */
/** @import { RunResult } from '#store/types.d.ts' */
/** @import { Module } from '#src/types.d.ts' */

/**
 * Raises an alert, one millisecond after whatever came before.
 *
 * @param {TestServices} t - The services
 * @param {string} kind - Its kind
 * @param {{ kind: string, id: string } | null} [subject] - What it is about
 * @param {Record<string, unknown>} [data] - More fields
 * @returns {Promise<number>} Its id
 */
const raise = async (t, kind, subject = null, data = {}) => {
  t.clock.advance(1);
  const event = await t.services.eventsLog.append('alert', {
    subject,
    data: { kind, level: 'warn', text: kind, ...data },
  });
  return event.id;
};

/**
 * Checks every alert and reads each one's outcome.
 *
 * @param {TestServices} t - The services
 * @returns {Promise<Record<number, unknown>>} The reason by id: null while
 * open, and undefined for a notice
 */
const outcomes = async t => {
  await t.services.eventsLog.sweepAlerts();
  const open = await t.services.eventsLog.recent({
    alerts: 'open',
    limit: 500,
  });
  const past = await t.services.eventsLog.recent({
    alerts: 'history',
    limit: 500,
  });
  return Object.fromEntries([
    ...open.map(({ id }) => [id, null]),
    ...past.map(({ id, data }) => [id, data.resolution]),
  ]);
};

/**
 * Records an orchestrator's change of state.
 *
 * @param {TestServices} t - The services
 * @param {string} state - The new state
 * @param {string} [orchestratorId] - Which one
 * @returns {Promise<VespiaryEvent>}
 */
const enter = (t, state, orchestratorId) =>
  t.services.eventsLog.append('orchestrator.state', {
    data: { state, orchestratorId },
  });

for (const driver of DRIVERS) {
  describe(`alert lifecycle (${driver})`, () => {
    it('ends each lasting problem with its own recovery only', async () => {
      await using t = await createTestServices({ driver });
      const pairs = [
        ['executor.provider_exhausted', 'executor.provider_available'],
        ['queue.stalled', 'queue.recovered'],
        ['capacity.memory', 'capacity.normal'],
        ['daemon.slow', 'daemon.normal'],
        ['disk', 'disk.normal'],
        ['usage.high', 'usage.normal'],
      ];
      for (const [problem, recovery] of pairs) {
        const subject = { kind: 'provider', id: 'one' };
        const old = await raise(t, problem, subject);
        const other = await raise(t, problem, { ...subject, id: 'two' });
        const end = await raise(t, recovery, subject, {
          level: 'info',
          alertTitle: `${problem} is over`,
        });
        const again = await raise(t, problem, subject);
        const now = await outcomes(t);
        assert.equal(now[old], `${problem} is over`, problem);
        assert.equal(now[other], null, problem);
        assert.equal(now[end], undefined, problem);
        assert.equal(now[again], null, problem);
      }
    });

    it('ends a runner problem by the problem its recovery names', async () => {
      await using t = await createTestServices({ driver });
      const subject = { kind: 'pool', id: 'one' };
      const offline = await raise(t, 'runner.github.offline', subject);
      const disk = await raise(t, 'runner.github.disk', subject);
      await raise(t, 'runner.github.recovered', subject, {
        level: 'info',
        text: 'Runner is online',
        resolves: 'runner.github.offline',
      });
      const now = await outcomes(t);
      assert.equal(now[offline], 'Runner is online');
      assert.equal(now[disk], null);
    });

    it('keeps only the newest alert that names a whole problem', async () => {
      await using t = await createTestServices({ driver });
      const subject = { kind: 'provider', id: 'codex' };
      const first = await raise(t, 'usage.high', subject);
      const second = await raise(t, 'usage.high', subject);
      const elsewhere = await raise(t, 'usage.high', {
        ...subject,
        id: 'claude',
      });
      const now = await outcomes(t);
      assert.equal(now[first], 'Replaced by a newer alert');
      assert.equal(now[second], null);
      assert.equal(now[elsewhere], null);
    });

    it('closes alerts about things that are gone', async () => {
      await using t = await createTestServices({ driver });
      const project = await createProject(t.services);
      const ids = [];
      for (const kind of ['job', 'request', 'node', 'runner', 'file-remote']) {
        const id = await raise(t, 'job', { kind, id: 'gone' });
        ids.push(id);
      }
      const kept = await raise(t, 'security', {
        kind: 'project',
        id: project.id,
      });
      // This one names a node by name, and that is not an id to look up.
      const login = await raise(t, 'merge.login', {
        kind: 'node',
        id: 'laptop',
      });
      const now = await outcomes(t);
      for (const id of ids) {
        assert.equal(now[id], 'No longer exists');
      }
      assert.equal(now[kept], null);
      assert.equal(now[login], null);
    });

    it('closes a blocker once answered and raises it again when reopened', async () => {
      await using t = await createTestServices({ driver });
      const { requests, eventsLog } = t.services;
      const [answered, closed] = await Promise.all(
        ['May I deploy?', 'May I delete it?'].map(text =>
          requests.post({
            kind: 'blocker',
            source: 'mcp',
            fromLabel: 'worker',
            text,
          })
        )
      );
      /**
       * @param {string} id - Request
       * @returns {Promise<number>}
       */
      const openFor = async id => {
        await eventsLog.sweepAlerts();
        const open = await eventsLog.recent({ alerts: 'open' });
        return open.filter(e => e.subjectId === id).length;
      };
      const before = await openFor(answered.id);
      assert.equal(before, 1);
      await requests.reply(answered.id, 'Yes', { by: 'owner' });
      await requests.close(closed.id, { by: 'owner' });
      for (const { id } of [answered, closed]) {
        const left = await openFor(id);
        assert.equal(left, 0);
      }
      await requests.reopen(closed.id, { by: 'owner' });
      const again = await openFor(closed.id);
      assert.equal(again, 1);
      const past = await eventsLog.recent({ alerts: 'history' });
      assert.deepEqual(
        past.map(e => e.data.resolution),
        ['No longer needs an answer', 'No longer needs an answer']
      );
    });

    it('closes a hook alert at the next start and a host key alert once pinned', async () => {
      await using t = await createTestServices({ driver });
      const node = /** @type {const} */ ({
        id: 'n1',
        name: 'box',
        role: 'member',
        version: '1',
      });
      await t.services.nodes.register(node);
      const about = { kind: 'node', id: 'n1' };
      const hooks = await raise(t, 'hooks', about, { level: 'error' });
      const unit = await raise(t, 'agent_unit', about, { level: 'error' });
      const disk = await raise(t, 'disk', about);
      let now = await outcomes(t);
      assert.equal(now[hooks], null);
      t.clock.advance(1);
      await t.services.nodes.register(node);
      const still = await raise(t, 'hooks', about, { level: 'error' });
      now = await outcomes(t);
      assert.equal(now[hooks], 'Checked again at start');
      assert.equal(now[unit], 'Checked again at start');
      assert.equal(now[disk], null);
      assert.equal(now[still], null);

      const remote = await t.services.fileRemotes.create({
        kind: 'sftp',
        name: 'files',
        host: 'files.example.com',
        user: 'user',
        password: 'pw',
      });
      /** @param {number} pinnedAt - When its key was pinned
       * @returns {Promise<RunResult>} */
      const pin = pinnedAt =>
        t.store.run('UPDATE file_remotes SET host_key = ? WHERE id = ?', [
          JSON.stringify({ pinnedAt }),
          remote.id,
        ]);
      await pin(t.clock.now());
      const key = await raise(t, 'integration.host_key_changed', {
        kind: 'file-remote',
        id: remote.id,
      });
      t.clock.advance(1);
      await t.services.fileRemotes.update(remote.id, { labels: ['office'] });
      now = await outcomes(t);
      assert.equal(now[key], null);
      await pin(t.clock.now());
      now = await outcomes(t);
      assert.equal(now[key], 'Host key pinned again');
    });

    it('closes a review alert when the review moves on, not while it is paused', async () => {
      await using t = await createTestServices({ driver });
      const work = await setup(t);
      const about = { kind: 'job', id: work.id };
      /** @param {string} status - Stored state
       * @param {Record<string,unknown>} data - Stored series
       * @returns {Promise<RunResult>} */
      const review = (status, data) =>
        t.store.run(
          'UPDATE jobs SET review_status = ?, review_data = ? WHERE id = ?',
          [status, JSON.stringify(data), work.id]
        );
      const asked = await raise(t, 'review.autopilot', about, {
        status: 'needs owner',
        approvalId: 'a1',
        cta: 'Decide',
      });
      await review('needs owner', { approvalId: 'a1' });
      let now = await outcomes(t);
      assert.equal(now[asked], null);
      await review('paused', { approvalId: 'a1', pausedFrom: 'needs owner' });
      now = await outcomes(t);
      assert.equal(now[asked], null);
      await review('approved', { approvedSha: 'abc' });
      const ready = await raise(t, 'review.autopilot', about, {
        level: 'info',
        status: 'approved',
        sha: 'abc',
        cta: 'Land',
      });
      now = await outcomes(t);
      assert.equal(now[asked], 'Review moved on');
      assert.equal(now[ready], null);
    });

    it('ends only the alerts whose fields match, and knows a fresh one', async () => {
      await using t = await createTestServices({ driver });
      const { eventsLog } = t.services;
      const work = await setup(t);
      const about = { kind: 'job', id: work.id };
      const match = { kind: 'review.autopilot', workId: 'w', sha: 'abc' };
      const wanted = await raise(t, match.kind, about, match);
      const others = [];
      for (const change of [{ sha: 'def' }, { workId: 'v' }, { kind: 'job' }]) {
        const id = await raise(t, match.kind, about, { ...match, ...change });
        others.push(id);
      }
      let fresh = await eventsLog.hasFreshAlert(match);
      assert.equal(fresh, true);
      const ended = await eventsLog.endAlerts(match, 'Joined the merge queue');
      assert.equal(ended, 1);
      fresh = await eventsLog.hasFreshAlert(match);
      assert.equal(fresh, false);
      const open = await eventsLog.recent({ alerts: 'open' });
      assert.deepEqual(
        open.map(e => e.id),
        others.toReversed()
      );
      const [past] = await eventsLog.recent({ alerts: 'history', limit: 1 });
      assert.equal(past.id, wanted);
      assert.equal(past.data.resolution, 'Joined the merge queue');
      const none = await eventsLog.endAlerts(match, 'Again');
      assert.equal(none, 0);
      assert.equal(t.eventsOf('alert.changed').length, 1);
      const old = { ...match, sha: 'def' };
      t.clock.advance(DAY_MS - 10);
      fresh = await eventsLog.hasFreshAlert(old);
      assert.equal(fresh, true);
      t.clock.advance(10);
      fresh = await eventsLog.hasFreshAlert(old);
      assert.equal(fresh, false);
    });

    it('leaves alerts about jobs and requests open on a satellite', async () => {
      await using t = await createTestServices({ driver });
      const { eventsLog } = t.services;
      const kept = [];
      for (const kind of ['job', 'request']) {
        const id = await raise(t, 'branch.unsaved', { kind, id: 'elsewhere' });
        kept.unshift(id);
      }
      await raise(t, 'disk', { kind: 'node', id: 'gone' });
      await eventsLog.sweepAlerts({ satellite: true });
      const open = await eventsLog.recent({ alerts: 'open' });
      assert.deepEqual(
        open.map(e => e.id),
        kept
      );
      t.clock.advance(7 * DAY_MS);
      await eventsLog.sweepAlerts({ satellite: true });
      const past = await eventsLog.recent({ alerts: 'history' });
      assert.deepEqual(
        past.map(e => e.data.resolution),
        ['No longer exists', 'Expired', 'Expired']
      );
    });

    it('closes an unsaved branch alert once the branch is pushed', async () => {
      await using t = await createTestServices({ driver });
      const work = await setup(t);
      const about = { kind: 'job', id: work.id };
      const unsaved = await raise(t, 'branch.unsaved', about);
      const cleanup = await raise(t, 'job', about);
      let now = await outcomes(t);
      assert.equal(now[unsaved], null);
      await t.store.run('UPDATE jobs SET metadata = ? WHERE id = ?', [
        '{"pushed":true}',
        work.id,
      ]);
      now = await outcomes(t);
      assert.equal(now[unsaved], 'Branch saved');
      assert.equal(now[cleanup], null);
    });

    it('closes a stuck publication alert only when its work is pushed', async () => {
      await using t = await createTestServices({ driver });
      const { jobs, queue } = t.services;
      const root = await setup(t, {}, 'root', {
        checkout: { commit: head, pushed: true },
      });
      const work = await queue.enqueue(
        {
          project: root.projectId,
          title: 'Fix round',
          prompt: 'fix',
          branch: 'fix',
        },
        by
      );
      await finish(t, 'done', { commit: head, pushed: false });
      const status = 'stuck';
      const reason = 'Could not publish fix after two retries.';
      const workId = work.id;
      await t.store.run(
        'UPDATE jobs SET review_status = ?, review_data = ? WHERE id = ?',
        [status, JSON.stringify({ workId, reason }), root.id]
      );
      const about = { kind: 'job', id: root.id };
      const alert = await raise(t, 'review.autopilot', about, {
        status,
        workId,
        text: reason,
      });
      let seen = await outcomes(t);
      assert.equal(seen[alert], null);
      const saved = await jobs.get(work.id);
      await jobs.recordPush(saved, null);
      seen = await outcomes(t);
      assert.equal(seen[alert], 'Branch saved');
    });

    it('closes a conflict alert once the review loop continued in another job', async () => {
      await using t = await createTestServices({ driver });
      const work = await setup(t);
      const about = { kind: 'job', id: work.id };
      const conflict = await raise(t, 'branch.conflict', about);
      for (const [workId, reason] of [
        [undefined, null],
        [work.id, null],
        ['j_refresh', 'Review moved on'],
      ]) {
        await t.store.run('UPDATE jobs SET review_data = ? WHERE id = ?', [
          workId ? JSON.stringify({ workId }) : null,
          work.id,
        ]);
        const now = await outcomes(t);
        assert.equal(now[conflict], reason);
      }
    });

    it('brings a screen alert back when the screen returns within the hour', async () => {
      await using t = await createTestServices({ driver });
      await enter(t, 'needs_login');
      const login = await raise(t, 'orchestrator.needs_login');
      const other = await raise(t, 'orchestrator.needs_login', null, {
        orchestratorId: 'other',
      });
      let now = await outcomes(t);
      assert.equal(now[login], null);
      await enter(t, 'working');
      now = await outcomes(t);
      assert.equal(now[login], 'Orchestrator recovered');
      assert.equal(now[other], null);
      await enter(t, 'needs_login');
      now = await outcomes(t);
      assert.equal(now[login], null);
      await enter(t, 'idle');
      t.clock.advance(HOUR_MS);
      now = await outcomes(t);
      assert.equal(now[login], 'Orchestrator recovered');
      // By now the orchestrator raises a new alert itself.
      await enter(t, 'needs_login');
      now = await outcomes(t);
      assert.equal(now[login], 'Orchestrator recovered');
    });

    it('closes a passing orchestrator problem once it works again', async () => {
      await using t = await createTestServices({ driver });
      const failed = await raise(t, 'orchestrator.failed');
      const dialog = await raise(t, 'orchestrator.dialog');
      const prompt = await raise(t, 'orchestrator.prompt');
      await enter(t, 'idle');
      let now = await outcomes(t);
      assert.equal(now[dialog], null);
      assert.equal(now[prompt], null);
      await enter(t, 'working');
      await enter(t, 'idle');
      now = await outcomes(t);
      assert.equal(now[dialog], 'Orchestrator recovered');
      assert.equal(now[prompt], 'Orchestrator recovered');
      // The orchestrator ends this one itself once a session lasts.
      assert.equal(now[failed], null);
    });

    it('marks old alerts stale and expires them after a week', async () => {
      await using t = await createTestServices({ driver });
      const { eventsLog } = t.services;
      const work = await setup(t);
      const about = { kind: 'job', id: work.id };
      const at = t.clock.now() + 1;
      const once = await raise(t, 'job', about);
      t.clock.set(at - 1);
      const lasting = await raise(t, 'orchestrator.account_waiting');
      t.clock.set(at - 1);
      const news = await raise(t, 'job', about, { level: 'info' });
      /** @param {number} age - Time since they were raised
       * @returns {Promise<unknown[]>} */
      const stateAfter = async age => {
        t.clock.set(at + age);
        await eventsLog.sweepAlerts();
        const events = await eventsLog.recent({ types: ['alert'] });
        const byId = new Map(events.map(e => [e.id, e.data]));
        return [once, lasting, news].map(id => {
          const { stale, resolution } = byId.get(id) ?? {};
          return resolution ?? stale;
        });
      };
      for (const [age, expected] of /** @type {const} */ ([
        [30 * MINUTE_MS - 1, [false, false, undefined]],
        [30 * MINUTE_MS, [true, false, undefined]],
        [DAY_MS - 1, [true, false, undefined]],
        [DAY_MS, [true, true, undefined]],
        [7 * DAY_MS - 1, [true, true, undefined]],
        [7 * DAY_MS, ['Expired', 'Expired', undefined]],
      ])) {
        const states = await stateAfter(age);
        assert.deepEqual(states, expected, `after ${age} ms`);
      }
    });

    it('never counts news as open, and tells listeners once per pass', async () => {
      await using t = await createTestServices({ driver });
      const { eventsLog } = t.services;
      const about = { kind: 'node', id: 'gone' };
      await raise(t, 'general', about, { level: 'info' });
      let open = await eventsLog.recent({ alerts: 'open' });
      assert.deepEqual(open, []);
      await eventsLog.sweepAlerts();
      assert.equal(t.eventsOf('alert.changed').length, 0);
      await raise(t, 'disk', about);
      await raise(t, 'capacity.memory', about);
      open = await eventsLog.recent({ alerts: 'open' });
      assert.equal(open.length, 2);
      const changed = await eventsLog.sweepAlerts();
      assert.equal(changed, 2);
      const again = await eventsLog.sweepAlerts();
      assert.equal(again, 0);
      assert.deepEqual(
        t.eventsOf('alert.changed').map(e => e.data),
        [{ count: 2 }]
      );
    });

    it('dismisses an alert with its earlier repeats, not a later one', async () => {
      await using t = await createTestServices({ driver });
      const { eventsLog } = t.services;
      const first = await raise(t, 'queue.stalled');
      const shown = await raise(t, 'queue.stalled');
      const later = await raise(t, 'queue.stalled');
      const other = await raise(t, 'orchestrator.account_waiting');
      const news = await raise(t, 'general', null, { level: 'info' });
      const count = await eventsLog.dismissAlerts([shown, news]);
      assert.equal(count, 3);
      const now = await outcomes(t);
      assert.deepEqual(
        [first, shown, later, other, news].map(id => now[id]),
        ['Dismissed', 'Dismissed', null, null, 'Dismissed']
      );
      const repeated = await eventsLog.dismissAlerts([shown, 999_999]);
      assert.equal(repeated, 0);
      assert.equal(t.eventsOf('alert.changed').length, 1);
    });

    it('pages open and past alerts apart, with current job titles', async () => {
      await using t = await createTestServices({ driver });
      const { eventsLog } = t.services;
      const work = await setup(t);
      const about = { kind: 'job', id: work.id };
      const ids = [];
      for (let i = 0; i < 3; i++) {
        const id = await raise(t, 'job', about, { subjectTitle: 'old title' });
        ids.push(id);
        await raise(t, 'job', about, { level: 'info' });
      }
      const page = await eventsLog.recent({ alerts: 'open', limit: 2 });
      assert.deepEqual(
        page.map(e => e.id),
        [ids[2], ids[1]]
      );
      assert.equal(page[0].data.subjectTitle, work.title);
      const rest = await eventsLog.recent({
        alerts: 'open',
        limit: 2,
        before: ids[1],
      });
      assert.deepEqual(
        rest.map(e => e.id),
        [ids[0]]
      );
      const past = await eventsLog.recent({ alerts: 'history' });
      assert.equal(past.length, 3);
    });
  });
}

it('finds the open alerts without reading the closed ones', async () => {
  await using t = await createTestServices();
  /** @type {string[]} */
  const plans = [];
  const { all } = t.store;
  t.store.all = async (sql, params) => {
    if (sql.includes('alert_closed_at IS NULL')) {
      const steps = await all(`EXPLAIN QUERY PLAN ${sql}`, params);
      plans.push(steps.map(step => step.detail).join());
    }
    return all(sql, params);
  };
  await t.services.eventsLog.sweepAlerts();
  await t.services.eventsLog.recent({ alerts: 'open', before: 9 });
  await t.services.eventsLog.dismissAlerts([1]);
  await t.services.eventsLog.hasFreshAlert({ kind: 'disk' });
  assert.equal(plans.length, 4);
  for (const plan of plans) {
    assert.match(plan, /^SEARCH events USING INDEX events_open_alerts/);
  }
});

/**
 * Starts the module that watches the alerts.
 *
 * @param {TestServices} t - The services
 * @param {{ leader?: boolean, mode?: string, log?: Logger }} [node] - What
 * kind of node it runs on
 * @returns {Promise<Module>}
 */
const watch = async (t, { leader = true, mode = 'standalone', log } = {}) => {
  const module = createAlertsModule({ delayMs: 1, intervalMs: HOUR_MS });
  await module.start?.(
    /** @type {ModuleContext} */ (
      /** @type {unknown} */ ({
        services: t.services,
        events: t.events,
        log: log ?? createLogger({ level: 'silent' }),
        config: { cluster: { mode } },
        isLeader: () => leader,
      })
    )
  );
  return module;
};

/**
 * @param {TestServices} t - The services
 * @returns {Promise<number>}
 */
const countOpen = async t => {
  const alerts = await t.services.eventsLog.recent({ alerts: 'open' });
  return alerts.length;
};

const gone = { kind: 'node', id: 'gone' };

it('checks the alerts at start, after an event and never once stopped', async () => {
  await using t = await createTestServices();
  await raise(t, 'disk', gone);
  const module = await watch(t);
  const atStart = await countOpen(t);
  assert.equal(atStart, 0);
  await raise(t, 'disk', gone);
  await waitUntil(async () => {
    const left = await countOpen(t);
    return left === 0;
  });
  await module.stop?.();
  await raise(t, 'disk', gone);
  await delay(20);
  const afterStop = await countOpen(t);
  assert.equal(afterStop, 1);
});

it('keeps the job alerts of a satellite, whose store has no jobs', async () => {
  await using t = await createTestServices();
  await raise(t, 'job', { kind: 'job', id: 'elsewhere' });
  const module = await watch(t, { leader: false, mode: 'satellite' });
  const open = await countOpen(t);
  assert.equal(open, 1);
  await module.stop?.();
});

it('checks once per store: on the leader and on a satellite', async () => {
  for (const [leader, mode, left] of /** @type {const} */ ([
    [true, 'member', 0],
    [false, 'member', 1],
    [false, 'satellite', 0],
  ])) {
    await using t = await createTestServices();
    await raise(t, 'disk', gone);
    const module = await watch(t, { leader, mode });
    const open = await countOpen(t);
    assert.equal(open, left, `${mode}, leading: ${leader}`);
    await module.stop?.();
  }
});

it('keeps checking after a pass fails', async test => {
  await using t = await createTestServices();
  const failing = test.mock.method(
    t.services.eventsLog,
    'sweepAlerts',
    async () => {
      throw new Error('store is busy');
    }
  );
  const log = createLogger({ level: 'silent' });
  const warn = test.mock.method(log, 'warn');
  const module = await watch(t, { log });
  await raise(t, 'disk');
  await waitUntil(() => failing.mock.callCount() >= 2);
  await module.stop?.();
  assert.ok(warn.mock.callCount() >= 1);
});
