import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';

import { createEventBus } from '#core/events.mjs';
import { createLogger } from '#core/logger.mjs';
import { createSecrets } from '#core/secrets.mjs';
import {
  createProject,
  createTestServices,
  TEST_KEY,
} from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';
import { reviewedAccount } from '#test/terms.mjs';
import { waitUntil } from '#test/wait.mjs';

import { createServices } from '../index.mjs';

/** @import { Services } from '../types.d.ts' */
/** @import { TestServices } from '#test/types.d.ts' */
/** @import { VespiaryEvent } from '../../core/types.d.ts' */
/** @import { Account, UsageWindowsRecord } from '../models.d.ts' */

const SIGNAL = 'data.changed';

/** @type {Parameters<Services['usage']['record']>[0]} */
const USAGE = { provider: 'claude', role: 'swarm', inputTokens: 1 };

/**
 * Records an audited change of an account.
 *
 * @param {Services} services - The services that make it
 * @param {string} [action] - The audited action
 * @returns {Promise<string>} The entry's id
 */
const change = (services, action = 'account.update') =>
  services.audit.record({ actor: 'cli', via: 'socket', action, target: 'x' });

/**
 * Adds an account the daemon may test.
 *
 * @param {Services} services - The services to add it with
 * @returns {Promise<Account>} The created account.
 */
const addAccount = services =>
  reviewedAccount(services, {
    provider: 'claude',
    label: 'work',
    authKind: 'api_key',
    secret: 'test',
  });

/**
 * The areas signalled so far, in order.
 *
 * @param {TestServices} t - The services and their recorder
 * @returns {unknown[]} The areas of the signals.
 */
const areasOf = t => t.eventsOf(SIGNAL).map(({ data }) => data.area);

for (const driver of DRIVERS) {
  describe(`change signals (${driver})`, () => {
    /** @type {Awaited<ReturnType<typeof createTestServices>>} */
    let t;
    beforeEach(async () => {
      t = await createTestServices({ driver });
    });
    afterEach(() => t.cleanup());

    it('names the area of an audited change once it committed, and stores nothing', async () => {
      await t.services.kv.transaction(async () => {
        await change(t.services);
        await change(t.services);
        assert.deepEqual(t.eventsOf(SIGNAL), [], 'not before the commit');
      });

      const signals = t.eventsOf(SIGNAL);
      assert.deepEqual(
        signals.map(({ id, data }) => ({ id, data })),
        [{ id: undefined, data: { area: 'account' } }]
      );
      const stored = await t.services.eventsLog.list();
      assert.deepEqual(stored, []);

      await change(t.services);
      assert.equal(t.eventsOf(SIGNAL).length, 2, 'outside a transaction too');
    });

    it('sends nothing for a rolled-back change or an area no page follows', async () => {
      await assert.rejects(
        t.services.kv.transaction(async () => {
          await change(t.services);
          throw new Error('undone');
        }),
        /undone/
      );
      await change(t.services, 'git.account.update');
      await change(t.services, 'fixture.update');
      assert.deepEqual(t.eventsOf(SIGNAL), []);
    });

    it('signals only areas followed by the dashboard', async () => {
      const areas = [
        'person',
        'group',
        'auth',
        'token',
        'memory',
        'standing-approval',
        'node',
      ];
      for (const area of areas) {
        await change(t.services, `${area}.update`);
      }
      await t.services.eventsLog.changed('unknown');
      assert.deepEqual(areasOf(t), areas);
    });

    it('signals tokens the daemon issues and ends without an audit entry', async () => {
      const { tokens } = t.services;
      const scope = 'job:j_example';
      await tokens.create({ label: 'worker', role: 'agent', scope });
      await tokens.revokeScope(scope);
      await tokens.revokeScope(scope);
      const runner = await tokens.create({
        label: 'runner',
        role: 'runner',
        scope: 'runner:rn_example',
      });
      await tokens.revoke(runner.id);
      assert.deepEqual(areasOf(t), ['token', 'token', 'token', 'token']);
    });

    it('names accounts for a changed secret, which may be the credential of one', async () => {
      for (const action of ['secret.rotate', 'secret.delete']) {
        await change(t.services, action);
      }

      assert.deepEqual(
        t.eventsOf(SIGNAL).map(({ data }) => data),
        [{ area: 'account' }, { area: 'account' }]
      );
    });

    it('names accounts when a seed writes them, or the daemon their use or health', async () => {
      const { accounts } = t.services;
      const { id } = await addAccount(t.services);
      assert.equal(t.eventsOf(SIGNAL).length, 1);
      const until = t.clock.now() + 1000;
      const steps = [
        () => accounts.update(id, { weight: 2 }),
        () => accounts.markUsed(id),
        () => accounts.setError(id, 'Authentication failed'),
        () => accounts.setCooldown(id, { until, error: 'usage limit' }),
        () => accounts.test(id),
      ];
      accounts.registerTester('claude', async () => ({ ok: true }));

      for (const [index, step] of steps.entries()) {
        await step();
        assert.equal(t.eventsOf(SIGNAL).length, index + 2);
      }
    });

    it('names projects when one is added, changed or removed, whoever does it', async () => {
      const { projects } = t.services;
      const areas = () => areasOf(t);
      const { id } = await projects.create({
        name: 'demo',
        sourceKind: 'git',
        source: 'https://github.com/example/demo.git',
      });
      assert.deepEqual(areas(), ['project']);

      await projects.update(id, { labels: ['gpu'] });
      assert.deepEqual(areas(), ['project', 'project']);
      await projects.update(id, {});
      assert.equal(areas().length, 2, 'nothing changed');

      await projects.remove(id);
      assert.deepEqual(areas(), ['project', 'project', 'project']);
    });

    it('names what an audited action of an operational page changed', async () => {
      for (const action of [
        'models.finished',
        'updates.cluster.drain',
        'integration.test',
        'catalog.available',
      ]) {
        await change(t.services, action);
      }
      // Every call a job makes to an MCP server is audited.
      await change(t.services, 'mcp-server.call');

      assert.deepEqual(areasOf(t), [
        'models',
        'updates',
        'integration',
        'catalog',
      ]);
    });

    it('names usage at once, then at most every five seconds while jobs report it', async test => {
      const { usage } = t.services;
      const report = () => usage.record(USAGE);
      test.mock.timers.enable({ apis: ['setTimeout'] });

      await report();
      assert.deepEqual(areasOf(t), ['usage']);
      await report();
      await report();
      test.mock.timers.tick(4999);
      assert.equal(areasOf(t).length, 1);
      test.mock.timers.tick(1);
      assert.equal(areasOf(t).length, 2, 'the reports in between');

      test.mock.timers.tick(60_000);
      assert.equal(areasOf(t).length, 2, 'nothing new');
      await report();
      assert.equal(areasOf(t).length, 3, 'at once again');
    });

    it('names usage for a snapshot that was written, not for one refused', async () => {
      const { queue, usage } = t.services;
      const project = await createProject(t.services);
      const job = await queue.enqueue(
        { project: project.id, title: 'work', prompt: 'work' },
        { by: 'test' }
      );
      t.recorded.length = 0;
      /**
       * @param {string} leaseToken - The lease it claims
       * @returns {Promise<string>} The id of the saved snapshot.
       */
      const snapshot = leaseToken =>
        usage.recordFromSatellite(
          {
            jobId: job.id,
            provider: 'claude',
            role: 'swarm',
            snapshot: { leaseToken, attempt: 'a1', entries: [{}] },
          },
          'n_sat'
        );

      await assert.rejects(snapshot('wrong'), { code: 'E_CONFLICT' });
      assert.deepEqual(areasOf(t), []);
      const lease = await queue.lease({ nodeId: 'n_sat' });
      await snapshot(String(lease?.leaseToken));
      assert.deepEqual(areasOf(t), ['usage']);
    });

    it('names accounts when a limit moved, not when it is only reported again', async () => {
      const { usageWindows } = t.services;
      const window = {
        kind: 'session',
        usedPercent: 40,
        resetsAt: null,
        windowMinutes: 300,
        observedAt: t.clock.now(),
      };
      /**
       * @param {Partial<typeof window>} [seen] - What the CLI says now
       * @returns {Promise<UsageWindowsRecord>} The recorded usage windows.
       */
      const report = seen =>
        usageWindows.record({
          provider: 'claude',
          accountId: null,
          windows: [{ ...window, ...seen }],
        });

      await report();
      assert.deepEqual(areasOf(t), ['account']);
      await report();
      assert.equal(areasOf(t).length, 1, 'the same reading');
      t.clock.advance(1000);
      await report({ usedPercent: 55, observedAt: t.clock.now() });
      assert.deepEqual(areasOf(t), ['account', 'account']);
    });

    it(
      'keeps nothing of a reading whose mark for the other members failed',
      { skip: driver === 'sqlite' && 'only members share a store' },
      async () => {
        const { usage, usageWindows, eventsLog } = t.services;
        const source = { provider: 'claude', accountId: null };
        const full = {
          ...source,
          windows: [
            {
              kind: 'session',
              usedPercent: 95,
              resetsAt: t.clock.now() + 3_600_000,
              windowMinutes: 300,
              observedAt: t.clock.now(),
            },
          ],
        };
        const { run } = t.store;
        const broken = mock.method(
          t.store,
          'run',
          (/** @type {string} */ sql, /** @type {any[]} */ params) =>
            params?.[0] === 'changes'
              ? Promise.reject(new Error('connection lost'))
              : run.call(t.store, sql, params)
        );
        await assert.rejects(usageWindows.record(full), /connection lost/);
        await assert.rejects(usage.record(USAGE), /connection lost/);
        broken.mock.restore();

        const known = await usageWindows.get(source);
        assert.equal(known, null);
        const spentSoFar = await usage.summary();
        assert.deepEqual(spentSoFar, []);
        // Reported again, it still warns.
        await usageWindows.record(full);
        const alerts = await eventsLog.recent({ alerts: 'open' });
        assert.deepEqual(
          alerts.map(({ data }) => data.kind),
          ['usage.high']
        );
      }
    );

    it(
      'tells a member what another one changed, once and never its own',
      { skip: driver === 'sqlite' && 'only members share a store' },
      async () => {
        const other = createServices({
          store: t.store,
          events: createEventBus(),
          log: createLogger({ level: 'silent' }),
          clock: t.clock,
          secrets: createSecrets(TEST_KEY),
          paths: t.paths,
          nodeId: 'n_other',
        });
        const { id } = await addAccount(t.services);
        await change(other);
        const all = mock.method(t.store, 'all');
        const polls = () => all.mock.callCount();
        /** Lets the tail read the store twice more. */
        const settle = async () => {
          const enough = polls() + 4;
          await waitUntil(() => polls() > enough);
        };
        const stop = t.services.eventsLog.startRemoteTail({ intervalMs: 10 });
        const remote = () => t.eventsOf(SIGNAL).filter(event => event.remote);

        try {
          await settle();
          assert.deepEqual(remote(), [], 'a change from before the start');

          await change(other);
          await waitUntil(() => remote().length === 1);
          assert.equal(remote()[0]?.nodeId, 'n_other');
          assert.deepEqual(remote()[0]?.data, { area: 'account' });

          await other.accounts.setCooldown(id, {
            until: t.clock.now() + 1000,
            error: 'usage limit',
          });
          await waitUntil(() => remote().length === 2);

          await other.projects.create({
            name: 'demo',
            sourceKind: 'git',
            source: 'https://github.com/example/demo.git',
          });
          await waitUntil(() => remote().length === 3);
          assert.deepEqual(remote()[2]?.data, { area: 'project' });

          // Its running jobs report usage all the time too.
          await other.usage.record(USAGE);
          await waitUntil(() => remote().length === 4);
          assert.deepEqual(remote()[3]?.data, { area: 'usage' });
          await other.usage.record(USAGE);
          await settle();
          assert.equal(remote().length, 4, 'at most every five seconds');

          await assert.rejects(
            other.kv.transaction(async () => {
              await change(other);
              throw new Error('undone');
            }),
            /undone/
          );
          const before = t.eventsOf(SIGNAL).length;
          await change(t.services);
          await settle();
          assert.equal(remote().length, 4);
          assert.equal(t.eventsOf(SIGNAL).length, before + 1);
        } finally {
          stop();
        }
      }
    );

    it(
      'holds up no other event while it waits for the mark of another member',
      { skip: driver === 'sqlite' && 'only members share a store' },
      async () => {
        await change(t.services);
        const marked = Promise.withResolvers();
        const commit = Promise.withResolvers();
        const other = t.store.tx(async () => {
          await t.store.run(
            "UPDATE kv SET key = key WHERE namespace = 'changes'"
          );
          marked.resolve(undefined);
          await commit.promise;
        });
        await marked.promise;

        const run = mock.method(t.store, 'run');
        /**
         * @param {string} text - What the event says
         * @returns {Promise<VespiaryEvent>} The appended event.
         */
        const append = text =>
          t.services.eventsLog.append('alert', { data: { text } });
        /** @type {Promise<unknown>[]} */
        const pending = [
          other,
          t.services.kv.transaction(async () => {
            await change(t.services);
            await append('after the mark');
          }),
        ];

        try {
          await waitUntil(() =>
            run.mock.calls.some(call => call.arguments[1]?.[0] === 'changes')
          );
          pending.push(append('unrelated'));
          await waitUntil(() => t.eventsOf('alert').length > 0, {
            what: 'the unrelated event',
            timeoutMs: 2000,
          });
        } finally {
          commit.resolve(undefined);
          await Promise.all(pending);
        }
      }
    );
  });
}
