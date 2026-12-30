import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { satelliteReadiness } from '#cluster/lease-terms.mjs';
import { reviewedAccount, unavailableExcept } from '#test/terms.mjs';
import { TERMS } from '#web/lib/terms.mjs';

import { accountReasons } from '../queue/availability.mjs';
import { by, queueSuite } from './queue-fixture.mjs';

/** @import { Project } from '../types.d.ts' */
/** @import { createTestServices } from '#test/services.mjs' */
/** @import { NodeInfo, LeasedJob } from '../types.d.ts' */

/** @type {Awaited<ReturnType<typeof createTestServices>>} */
let t;

/** @type {Project} */
let project;

/**
 * @param {string} id @param {'member'|'satellite'} role
 * @returns {Promise<NodeInfo>}
 */
const join = (id, role) =>
  t.services.nodes.register({ id, name: id, role, version: '1' });

queueSuite(
  (enqueue, expectOrder) => {
    it('uses worker offers for automatic reviews and repairs while preserving explicit targets', async () => {
      const { queue, settings } = t.services;
      const worker = await join('worker', 'satellite');
      const offer = {
        nodeId: worker.id,
        noFileProjects: true,
        unavailable: { codex: 'is signed out' },
        pendingTerms: ['ready:claude:worker'],
      };
      await queue.lease(offer);
      const review = await queue.enqueue(
        {
          project: project.id,
          title: 'Review',
          prompt: 'inspect',
          kind: 'review',
        },
        { by: 'review-autopilot' }
      );
      assert.equal(review.provider, 'claude');
      const repair = await queue.enqueue(
        {
          project: project.id,
          title: 'Repair',
          prompt: 'repair',
          provider: 'codex',
          metadata: { repairFrom: 'base' },
        },
        { by: 'merge-queue' }
      );
      assert.equal(repair.provider, 'claude');
      const explicit = await enqueue('chosen', {
        provider: 'codex',
        metadata: { automaticProvider: true },
      });
      assert.equal(explicit.provider, 'codex');
      const reason = await queue.jobHold(explicit.id, [worker]);
      assert.match(reason ?? '', /Codex.*sign in/i);
      await settings.update('swarm', { fallbacks: ['claude'] });
      const job = await enqueue('default');
      assert.equal(job.provider, 'claude');
      await assert.rejects(
        queue.enqueue(
          {
            project: project.id,
            title: 'Conflict',
            prompt: 'repair',
            mode: 'ro',
            provider: 'codex',
            metadata: { hunkOnly: true },
          },
          { by: 'merge-queue' }
        ),
        /No worker can run codex/
      );
    });

    for (const role of /** @type {const} */ (['member', 'satellite'])) {
      for (const timing of ['at enqueue', 'at lease']) {
        it(`uses a standalone Claude login ${timing} (${role})`, async () => {
          const { queue, settings } = t.services;
          await settings.update('swarm', { fallbacks: [] });
          const worker = await join('worker', role);
          /** @type {string[]} */
          const pendingTerms = [];
          const offer = {
            nodeId: worker.id,
            unavailable: {
              ...unavailableExcept('claude'),
              codex: 'is signed out',
            },
            ...(role === 'satellite' && {
              noFileProjects: true,
              pendingTerms,
              satelliteReady: satelliteReadiness(pendingTerms).satelliteReady,
            }),
          };
          if (timing === 'at enqueue') {
            await queue.lease(offer);
          }
          const job = await queue.enqueue(
            {
              project: project.id,
              title: 'Review',
              prompt: 'inspect',
              kind: 'review',
            },
            { by: 'review-autopilot' }
          );
          assert.equal(
            job.provider,
            timing === 'at enqueue' ? 'claude' : 'codex'
          );
          const lease = await queue.lease(offer);
          assert.equal(lease?.id, job.id);
          assert.equal(lease.provider, 'claude');
        });
      }

      for (const alternative of ['ready', 'unavailable']) {
        it(`routes primary terms holds (${role}, Claude ${alternative})`, async () => {
          const { accounts, queue, settings } = t.services;
          await settings.update('swarm', { fallbacks: [] });
          const worker = await join('worker', role);
          await reviewedAccount(t.services, {
            provider: 'claude',
            label: 'Claude',
            authKind: 'api_key',
            secret: 'test',
          });
          const job = await queue.enqueue(
            {
              project: project.id,
              title: 'Review',
              prompt: 'inspect',
              kind: 'review',
            },
            { by: 'review-autopilot' }
          );
          assert.equal(job.provider, 'codex');
          await accounts.create({
            provider: 'codex',
            label: 'Codex',
            authKind: 'api_key',
            secret: 'test',
          });
          const ready = alternative === 'ready';
          const pendingTerms = ['codex', 'ready:claude:worker'];
          const offer = {
            nodeId: worker.id,
            unavailable: unavailableExcept(
              'codex',
              ...(ready ? ['claude'] : [])
            ),
            ...(role === 'satellite' && {
              noFileProjects: true,
              pendingTerms,
              satelliteReady: satelliteReadiness(pendingTerms).satelliteReady,
            }),
          };
          await queue.lease({ ...offer, capacity: 0 });
          const reason = await queue.jobHold(job.id, [worker]);
          assert.equal(
            reason,
            ready ? null : 'OpenAI Codex account terms need review on its node'
          );
          const snapshot = await queue.holds([worker]);
          assert.deepEqual(snapshot.reasons, reason ? { [reason]: 1 } : {});
          const lease = await queue.lease(offer);
          if (ready) {
            assert.equal(lease?.id, job.id);
            assert.equal(lease.provider, 'claude');
          } else {
            assert.equal(lease, null);
          }
        });
      }
    }

    for (const role of /** @type {const} */ (['member', 'satellite'])) {
      it(`walks past a fallback with pending terms before leasing (${role})`, async () => {
        const { accounts, queue } = t.services;
        const worker = await join('worker', role);
        await accounts.create({
          provider: 'claude',
          label: 'Claude',
          authKind: 'api_key',
          secret: 'test',
        });
        await reviewedAccount(t.services, {
          provider: 'grok',
          label: 'Grok',
          authKind: 'api_key',
          secret: 'test',
        });
        const job = await queue.enqueue(
          {
            project: project.id,
            title: 'Review',
            prompt: 'inspect',
            kind: 'review',
          },
          { by: 'review-autopilot' }
        );
        assert.equal(job.provider, 'codex');
        const unavailable = {
          ...unavailableExcept('claude'),
          codex: 'is signed out',
        };
        const pendingTerms = ['claude', 'ready:grok:grok'];
        const offer = {
          nodeId: worker.id,
          ...(role === 'satellite' && {
            noFileProjects: true,
            pendingTerms,
            satelliteReady: satelliteReadiness(pendingTerms).satelliteReady,
          }),
        };
        const refused = await queue.lease({ ...offer, unavailable });
        assert.equal(refused, null);
        const reason = 'Claude Code account terms need review on its node';
        const hold = await queue.jobHold(job.id, [worker]);
        assert.equal(hold, reason);
        const held = await queue.holds([worker]);
        assert.deepEqual(held.reasons, { [reason]: 1 });
        await queue.lease({
          ...offer,
          capacity: 0,
          unavailable: {
            ...unavailableExcept('claude', 'grok'),
            codex: 'is signed out',
          },
        });
        const runnable = await queue.jobHold(job.id, [worker]);
        assert.equal(runnable, null);
        const snapshot = await queue.holds([worker]);
        assert.equal(snapshot.total, 0);
        const lease = await queue.lease({
          ...offer,
          unavailable: {
            ...unavailableExcept('claude', 'grok'),
            codex: 'is signed out',
          },
        });
        assert.equal(lease?.id, job.id);
        assert.equal(lease.provider, 'grok');
      });
    }

    for (const [fallback, model] of [
      ['claude', 'claude-sonnet-4-6'],
      ['claude:claude-haiku-4-5', 'claude-haiku-4-5'],
    ]) {
      it(`keeps the effective worker model for enqueue fallback ${fallback}`, async () => {
        const { queue, settings } = t.services;
        const worker = await join('worker', 'member');
        await settings.update('swarm', {
          fallbacks: [fallback],
          nodeModels: [
            {
              nodeId: worker.id,
              provider: 'claude',
              model: 'claude-sonnet-4-6',
            },
          ],
        });
        const offer = {
          nodeId: worker.id,
          unavailable: { codex: 'is signed out' },
        };
        await queue.lease(offer);
        const job = await enqueue('default');
        assert.equal(job.provider, 'claude');
        const lease = await queue.lease(offer);
        assert.equal(lease?.id, job.id);
        assert.equal(lease.model, model);
      });
    }

    for (const flag of [true, false, 'client value']) {
      it(`preserves client automaticProvider metadata without routing from it (${flag})`, async () => {
        const { queue } = t.services;
        const worker = await join('worker', 'member');
        await reviewedAccount(t.services, {
          provider: 'claude',
          label: 'ready',
          authKind: 'api_key',
          secret: 'test',
        });
        const metadata = { automaticProvider: flag, tag: 'ok' };
        const job = await enqueue('explicit', { provider: 'codex', metadata });
        assert.deepEqual(job.metadata, metadata);
        await t.store.run(
          'UPDATE jobs SET automatic_provider=NULL, metadata=? WHERE id=?',
          [JSON.stringify(metadata), job.id]
        );
        const loaded = await t.services.jobs.get(job.id);
        assert.deepEqual(loaded.metadata, metadata);
        const offer = {
          nodeId: worker.id,
          unavailable: { codex: 'is signed out' },
        };
        const refused = await queue.lease(offer);
        assert.equal(refused, null);
        const held = await queue.jobHold(job.id, [worker]);
        assert.match(held ?? '', /Codex/i);
        const lease = await queue.lease({ ...offer, unavailable: {} });
        assert.equal(lease?.id, job.id);
        assert.equal(lease.provider, 'codex');
      });
    }

    for (const [scenario, capacity] of /** @type {const} */ ([
      ['zero capacity', 0],
      ['at capacity', 1],
      ['spare capacity', 1],
    ])) {
      it(`only suppresses a provider hold on the signing-only path (${scenario})`, async () => {
        const { queue, settings } = t.services;
        const worker = await join('worker', 'member');
        await settings.update('swarm', {
          maxConcurrentJobs: capacity,
          fallbacks: [],
        });
        if (scenario === 'at capacity') {
          const occupant = await enqueue('occupant', { provider: 'claude' });
          const leased = await queue.lease({ nodeId: worker.id, capacity });
          assert.equal(leased?.id, occupant.id);
        }
        const queued = await queue.enqueue(
          {
            project: project.id,
            title: 'Sign',
            prompt: 'sign',
            mode: 'rw',
            provider: 'codex',
            nodeAffinity: worker.id,
            metadata: { requireSignature: true, deterministic: true },
          },
          { by: 'merge-queue' }
        );
        const offer = {
          nodeId: worker.id,
          capacity,
          unavailable: { ...unavailableExcept(), codex: 'is signed out' },
        };
        const spare = scenario === 'spare capacity';
        if (spare) {
          const refused = await queue.lease(offer);
          assert.equal(refused, null);
        }
        const hold = await queue.jobHold(queued.id, [worker]);
        const held = await queue.holds([worker]);
        if (spare) {
          assert.match(hold ?? '', /Codex.*sign in/i);
          assert.deepEqual(held.reasons, { [String(hold)]: 1 });
        } else {
          assert.equal(hold, null);
          assert.equal(held.total, 0);
          const lease = await queue.lease(offer);
          assert.equal(lease?.id, queued.id);
          assert.equal(lease.provider, 'codex');
        }
      });
    }

    for (const [scenario, mac, capacity, reason] of /** @type {const} */ ([
      ['pinned zero capacity', false, 0, 'worker runs no jobs'],
      ['unpinned zero capacity', false, 0, 'no matching node has job capacity'],
      ['macOS Ollama fallback', true, 1, null],
      [
        'macOS Ollama fallback at zero capacity',
        true,
        0,
        'no matching node has job capacity',
      ],
    ])) {
      it(`agrees with leasing on worker eligibility (${scenario})`, async () => {
        const { nodes, queue, settings } = t.services;
        const worker = await nodes.register({
          id: 'worker',
          name: 'worker',
          role: 'member',
          capabilities: ['agents'],
          platform: mac ? 'darwin' : 'linux',
          version: '1',
        });
        const queued = await enqueue('default', {
          ...(scenario === 'pinned zero capacity' && {
            nodeAffinity: worker.id,
          }),
        });
        await settings.update('swarm', {
          maxConcurrentJobs: capacity,
          fallbacks: mac ? ['ollama:qwen:8b'] : [],
        });
        const hold = await queue.jobHold(queued.id, [worker]);
        const held = await queue.holds([worker]);
        assert.equal(hold, reason);
        assert.equal(held.total, reason ? 1 : 0);
        const offer = { nodeId: worker.id, capacity, unavailable: {} };
        const lease = await queue.lease(offer);
        if (reason) {
          assert.equal(lease, null);
        } else {
          assert.equal(lease?.id, queued.id);
          assert.equal(lease.provider, 'ollama');
        }
        if (mac && !capacity) {
          await settings.update('swarm', { maxConcurrentJobs: 1 });
          const resumed = await queue.lease({ ...offer, capacity: 1 });
          assert.equal(resumed?.id, queued.id);
          assert.equal(resumed.provider, 'ollama');
        }
      });
    }

    it('does not count a satellite login for a file project', async () => {
      const worker = await join('worker', 'satellite');
      const { queue } = t.services;
      await queue.lease({
        nodeId: worker.id,
        noFileProjects: true,
        unavailable: {},
      });
      const job = await enqueue('file', { provider: 'codex' });
      await t.store.run("UPDATE projects SET source_kind='sftp' WHERE id=?", [
        project.id,
      ]);
      const hold = await queue.jobHold(job.id, [worker]);
      assert.equal(
        hold,
        'no matching node meets the job’s worker requirements'
      );
      const held = await queue.holds([worker]);
      assert.equal(held.total, 1);
    });

    for (const [scenario, reason] of [
      ['offline', 'all matching nodes are offline'],
      ['missing label', 'no matching node meets the job’s worker requirements'],
    ]) {
      it(`reports worker requirements before provider holds (${scenario})`, async () => {
        const { queue, nodes } = t.services;
        const worker = await join('worker', 'member');
        const job = await enqueue('waiting', {
          labels: scenario === 'missing label' ? ['special'] : [],
        });
        if (scenario === 'offline') {
          t.clock.advance(3_600_000);
        }
        const snapshot = await nodes.list();
        const hold = await queue.jobHold(job.id, snapshot);
        assert.equal(hold, reason);
        const summary = await queue.holds(snapshot);
        assert.deepEqual(summary.reasons, {
          [reason]: 1,
        });

        await nodes.heartbeat(worker.id);
        const offer = { nodeId: worker.id, unavailable: {} };
        const before = await queue.lease(offer);
        if (scenario === 'offline') {
          assert.equal(before?.id, job.id);
        } else {
          assert.equal(before, null);
          const labeled = await nodes.register({
            id: 'labeled',
            role: 'member',
            name: 'labeled',
            version: '1',
            labels: ['special'],
          });
          const leased = await queue.lease({
            ...offer,
            nodeId: labeled.id,
            labels: ['special'],
          });
          assert.equal(leased?.id, job.id);
        }
      });
    }

    for (const [route, grokState, runsEarly] of [
      ['automatic', 'available', true],
      ['automatic', 'unavailable', false],
      ['configured', 'available', true],
      ['configured', 'unavailable', false],
      ['pinned', 'available', false],
      ['automatic', 'at capacity', false],
    ]) {
      it(`agrees with leasing during a usage-limit requeue (${route}, Grok ${grokState})`, async () => {
        const { queue, settings } = t.services;
        await settings.update('swarm', {
          fallbacks: route === 'configured' ? ['grok'] : [],
        });
        const worker = await join('worker', 'member');
        await reviewedAccount(t.services, {
          provider: 'grok',
          label: 'Grok',
          authKind: 'api_key',
          secret: 'test',
        });
        const codex = await reviewedAccount(t.services, {
          provider: 'codex',
          label: 'Codex',
          authKind: 'api_key',
          secret: 'test',
        });
        const job = await queue.enqueue(
          {
            project: project.id,
            title: 'Review',
            prompt: 'inspect',
            kind: 'review',
            ...(route === 'configured' && { provider: 'codex' }),
            ...(route === 'pinned' && { accountId: codex.id }),
          },
          { by: 'review-autopilot' }
        );
        const full = grokState === 'at capacity';
        const offer = {
          nodeId: worker.id,
          ...(full && { providerLimits: { grok: 1 } }),
          unavailable:
            grokState !== 'unavailable'
              ? unavailableExcept('codex', 'grok')
              : unavailableExcept('codex'),
        };
        if (full) {
          const busy = await enqueue('busy', { provider: 'grok', priority: 1 });
          const leased = await queue.lease(offer);
          assert.equal(leased?.id, busy.id);
        }
        const initial = await queue.lease(offer);
        assert.equal(initial?.id, job.id);
        assert.equal(initial.provider, 'codex');
        const until = t.clock.now() + 3_600_000;
        await queue.fail(job.id, initial.leaseToken, {
          error: 'usage limit',
          usageLimited: { availableAt: until },
        });
        const held = await queue.holds([worker]);
        assert.equal(held.total, runsEarly ? 0 : 1);
        assert.equal(held.until, runsEarly ? undefined : until);
        const hold = await queue.jobHold(job.id, [worker]);
        assert.equal(hold, runsEarly ? null : 'usage limit');
        const leased = await queue.lease(offer);
        const target = leased && [leased.id, leased.provider];
        assert.deepEqual(target, runsEarly ? [job.id, 'grok'] : null);
      });
    }

    for (const ready of [true, false]) {
      it(`checks a local fallback before the first worker offer (Claude ${ready ? 'ready' : 'terms pending'})`, async () => {
        const { accounts, queue, settings } = t.services;
        const worker = await join('worker', 'member');
        await settings.update('swarm', { fallbacks: ['claude'] });
        const codex = await reviewedAccount(t.services, {
          provider: 'codex',
          label: 'Codex',
          authKind: 'api_key',
          secret: 'test',
        });
        const claude = /** @type {const} */ ({
          provider: 'claude',
          label: 'Claude',
          authKind: 'api_key',
          secret: 'test',
        });
        if (ready) {
          await reviewedAccount(t.services, claude);
        } else {
          await accounts.create(claude);
        }
        const job = await enqueue('waiting', { provider: 'codex' });
        await accounts.setCooldown(codex.id, {
          until: t.clock.now() + 60_000,
          error: 'usage limit',
        });
        const summary = await queue.holds([worker]);
        assert.deepEqual(summary.reasons, ready ? {} : { 'usage limit': 1 });
        const lease = await queue.lease({ nodeId: worker.id });
        assert.equal(lease?.id, ready ? job.id : undefined);
        assert.equal(lease?.provider, ready ? 'claude' : undefined);
      });
    }

    it('counts drains and provider cooldowns only for matching queued jobs', async () => {
      const { queue, nodes, accounts } = t.services;
      const node = await nodes.register({
        id: 'worker',
        name: 'worker',
        role: 'member',
        version: '1',
      });
      await enqueue('waiting', { provider: 'claude' });
      const drain = await queue.holds([{ ...node, draining: true }]);
      assert.deepEqual(drain.reasons, { 'node draining': 1 });
      const account = await accounts.create({
        provider: 'claude',
        label: 'primary',
        authKind: 'cli_login',
      });
      await accounts.setError(account.id, 'temporary');
      const cooldown = await queue.holds([node]);
      assert.deepEqual(cooldown.reasons, { 'provider cooldown': 1 });
      const hidden = await queue.holds([node], { projectIds: [] });
      assert.equal(hidden.total, 0);
    });

    it('parks (holds), resumes in place and retries at the end', async () => {
      const a = await enqueue('a');
      await enqueue('b');
      await enqueue('c');
      const held = await t.services.queue.park(a.id, by);
      assert.equal(held.state, 'parked');
      assert.equal(held.metadata.parkReason, 'held');
      assert.equal(t.eventsOf('job.parked')[0]?.data.title, 'a');
      await expectOrder(['b', 'c']);
      const resumed = await t.services.queue.resume(a.id, by);
      assert.equal(resumed.state, 'queued');
      assert.equal(resumed.metadata.parkReason, undefined);
      await expectOrder(['a', 'b', 'c']);
      await t.services.queue.cancel(a.id, by);
      const retried = await t.services.queue.retry(a.id, by);
      assert.equal(retried.state, 'queued');
      await expectOrder(['b', 'c', 'a']);
      await t.services.queue.park(a.id, by);
      await assert.rejects(t.services.queue.park(a.id, by), {
        code: 'E_CONFLICT',
      });
      const fresh = await enqueue('d');
      await assert.rejects(t.services.queue.retry(fresh.id, by), {
        code: 'E_CONFLICT',
      });
    });

    it('counts a limited soft pin when the other login is unsigned', async () => {
      const { queue, accounts } = t.services;
      const a = await reviewedAccount(t.services, {
        provider: 'codex',
        label: 'primary',
        authKind: 'api_key',
        secret: 'test',
      });
      await accounts.create({
        provider: 'codex',
        label: 'other',
        authKind: 'cli_login',
      });
      await accounts.setCooldown(a.id, {
        until: t.clock.now() + 60000,
        error: 'usage limit',
      });
      await enqueue('soft', { accountId: a.id, accountFailover: true });
      const held = await queue.holds([]);
      assert.deepEqual(held.reasons, { 'account primary is usage limited': 1 });
    });

    describe('signed-out fallback routing', () => {
      for (const skipFirst of [true, false]) {
        it(`routes around signed-out accounts after cooldown (skip first fallback: ${skipFirst})`, async () => {
          const { queue, accounts, settings } = t.services;
          await settings.update('swarm', { fallbacks: ['claude', 'grok'] });
          for (const provider of /** @type {const} */ (['codex', 'claude'])) {
            const a = await reviewedAccount(t.services, {
              provider,
              label: provider,
              authKind: 'api_key',
              secret: 'test',
            });
            if (provider === 'codex' || skipFirst) {
              await accounts.setError(a.id, 'Authentication failed');
            }
            if (provider === 'codex') {
              await enqueue('strict', { accountId: a.id });
            }
          }
          t.clock.advance(3600000);
          const job = await enqueue('auto');
          const leased = await queue.lease({ nodeId: 'n1' });
          assert.equal(leased?.id, job.id);
          assert.equal(leased.provider, skipFirst ? 'grok' : 'claude');
        });
      }
    });
    it('uses satellite account eligibility with primary policy', async () => {
      const { queue, settings, accounts } = t.services;
      await t.services.nodes.register({
        id: 'n1',
        name: 'n1',
        role: 'satellite',
        version: '1',
      });
      await settings.update('swarm', { fallbacks: ['claude', 'grok'] });
      const account = await reviewedAccount(t.services, {
        provider: 'claude',
        label: 'primary',
        authKind: 'cli_login',
      });
      await accounts.setCooldown(account.id, {
        until: t.clock.now() + 60000,
        error: 'weekly',
      });
      await settings.update('providers', { claude: { enabled: false } });
      await enqueue('satellite');
      const lease = await queue.lease({
        nodeId: 'n1',
        noFileProjects: true,
        unavailable: { codex: 'has no enabled accounts' },
      });
      assert.equal(lease?.provider, 'claude');
    });

    it('reports a pinned node that has never registered', async () => {
      const { nodes, queue } = t.services;
      const node = await nodes.register({
        id: 'n1',
        name: 'n1',
        role: 'member',
        version: '1',
      });
      const job = await enqueue('pinned', { nodeAffinity: 'future-node' });
      const reason = 'waiting for pinned node future-node to register';
      const hold = await queue.jobHold(job.id, [node]);
      assert.equal(hold, reason);
      const summary = await queue.holds([node]);
      assert.deepEqual(summary, {
        total: 1,
        reasons: { [reason]: 1 },
      });
    });

    it('skips missing first and fallback CLIs despite unknown auth', async () => {
      const { queue, settings } = t.services;
      await settings.update('swarm', { fallbacks: ['grok', 'claude'] });
      await enqueue('missing');
      const lease = await queue.lease({
        nodeId: 'n1',
        unavailable: { codex: 'is unavailable', grok: 'is unavailable' },
      });
      assert.equal(lease?.provider, 'claude');
    });

    describe('account pin routing', () => {
      for (const { mode, kept } of [
        { mode: 'inherit', kept: false },
        { mode: 'replace', kept: false },
        { mode: 'keep', kept: true },
        { mode: 'explicit', kept: true },
      ]) {
        it(`leases reviews after a swarm provider change (${mode})`, async () => {
          const { queue, settings } = t.services;
          const key = {
            authKind: /** @type {const} */ ('api_key'),
            secret: 'test',
          };
          const codex = await reviewedAccount(t.services, {
            ...key,
            provider: 'codex',
            label: 'first',
          });
          const claude = await reviewedAccount(t.services, {
            ...key,
            provider: 'claude',
            label: 'second',
          });
          await settings.update('swarm', {
            review: {
              provider: mode === 'keep' ? 'codex' : null,
              account: codex.id,
              accountFailover: true,
            },
          });
          await settings.update('swarm', {
            provider: 'claude',
            ...(mode === 'replace' && { review: { account: claude.id } }),
            ...(mode === 'explicit' && { review: { provider: 'codex' } }),
          });
          const replacement = mode === 'replace' ? claude.id : null;
          const expected = kept ? codex.id : replacement;
          const swarm = await settings.get('swarm');
          assert.equal(swarm.review.account, expected);
          assert.equal(swarm.review.accountFailover, kept);
          const job = await enqueue('inspect', { kind: 'review' });
          assert.equal(job.accountId, expected);
          const lease = await queue.lease({ nodeId: 'n1' });
          assert.equal(lease?.id, job.id);
          assert.equal(lease?.provider, kept ? 'codex' : 'claude');
        });
      }

      for (const disabled of [true, false]) {
        it(`reports the strict pin's hold when all accounts are blocked (disabled: ${disabled})`, async () => {
          const { queue, accounts } = t.services;
          for (const label of ['first', 'second']) {
            const account = await accounts.create({
              provider: 'codex',
              label,
              authKind: 'cli_login',
            });
            if (label === 'second') {
              await enqueue('strict', { accountId: account.id });
            }
            if (disabled) {
              await accounts.update(account.id, { enabled: false });
            }
          }
          const held = await queue.holds([]);
          const reason = disabled ? 'disabled' : 'signed out';
          assert.deepEqual(held.reasons, {
            [`account second is ${reason}`]: 1,
          });
        });
      }
    });

    it('applies a failover-only change to the pin the job keeps', async () => {
      const { queue, settings } = t.services;
      const on = { accountFailover: true };
      const pinned = await enqueue('strict', { accountId: 'primary' });
      const edit = { ...by, partial: true, mayChangeAccount: true };
      const edited = await queue.setModel(pinned.id, on, edit);
      assert.equal(edited.accountId, 'primary');
      assert.equal(edited.metadata.accountFailover, true);
      await queue.park(pinned.id, by);
      const resumed = await queue.resume(pinned.id, by, {
        accountFailover: false,
      });
      assert.equal(resumed.metadata.accountFailover, false);
      await queue.cancel(pinned.id, by);
      const copy = await queue.rerunInput(pinned.id, on);
      assert.equal(copy.accountId, 'primary');
      assert.equal(copy.accountFailover, true);
      const strict = await queue.rerunInput(pinned.id);
      assert.equal(strict.accountFailover, false);
      const retried = await queue.retry(pinned.id, by, on);
      assert.equal(retried.accountId, 'primary');
      assert.equal(retried.metadata.accountFailover, true);

      await settings.update('swarm', { account: 'team' });
      const inherited = await enqueue('inherited', on);
      assert.equal(inherited.accountId, 'team');
      assert.equal(inherited.metadata.accountFailover, true);
      await settings.update('swarm', { accountFailover: true });
      const refused = await enqueue('refused', { accountFailover: false });
      assert.equal(refused.accountId, 'team');
      assert.equal(refused.metadata.accountFailover ?? false, false);
    });

    it('clears the old account and failover when switching providers', async () => {
      const job = await enqueue('switch', {
        provider: 'codex',
        accountId: 'primary',
        accountFailover: true,
      });
      const changed = await t.services.queue.setModel(
        job.id,
        { provider: 'claude', model: null, effort: null },
        { ...by, mayChangeAccount: true }
      );
      assert.equal(changed.accountId, null);
      assert.equal(changed.metadata.accountFailover, false);
    });

    it('holds disabled pins until switched, and permits same-provider failover', async () => {
      const { queue, accounts, settings } = t.services;
      const a = await reviewedAccount(t.services, {
        provider: 'codex',
        label: 'primary',
        authKind: 'api_key',
        secret: 'test',
      });
      const b = await reviewedAccount(t.services, {
        provider: 'codex',
        label: 'secondary',
        authKind: 'api_key',
        secret: 'test',
      });
      await settings.update('swarm', { account: a.id });
      const pinned = await enqueue('strict');
      const soft = await enqueue('soft', {
        accountId: a.id,
        accountFailover: true,
      });
      await accounts.update(a.id, { enabled: false });
      const held = await queue.holds([]);
      assert.deepEqual(held.reasons, { 'account primary is disabled': 1 });
      const first = await queue.lease({ nodeId: 'n1' });
      assert.equal(first?.id, soft.id);
      const chosen = await accounts.pick('codex', {
        availableOnly: true,
        pinned: a.id,
        accountFailover: true,
      });
      assert.equal(chosen?.id, b.id);
      const running = await queue.markRunning(
        soft.id,
        String(first?.leaseToken),
        { usedAccountId: b.id }
      );
      assert.equal(running.metadata.usedAccountId, b.id);
      assert.equal(running.accountId, a.id);
      const changed = await queue.setModel(
        pinned.id,
        { accountId: null },
        { ...by, partial: true, mayChangeAccount: true }
      );
      assert.equal(changed.attempts, 0);
      const next = await queue.lease({ nodeId: 'n1' });
      assert.equal(next?.id, pinned.id);
    });

    it('runs Automatic on the CLI login once every managed account is disabled', async () => {
      const { queue, accounts, settings } = t.services;
      await settings.update('swarm', { fallbacks: ['claude'] });
      const account = await reviewedAccount(t.services, {
        provider: 'codex',
        label: 'primary',
        authKind: 'api_key',
        secret: 'test',
      });
      const strict = await enqueue('strict', { accountId: account.id });
      const soft = await enqueue('soft', {
        accountId: account.id,
        accountFailover: true,
      });
      const auto = await enqueue('auto');
      await accounts.update(account.id, { enabled: false });
      /** @type {Map<string, string>} */
      const reasons = new Map();
      await accountReasons(accounts, reasons);
      const unavailable = Object.fromEntries(reasons);
      const leased = await queue.lease({ nodeId: 'n1', unavailable });
      assert.equal(leased?.id, auto.id);
      assert.equal(leased.provider, 'codex');
      const picked = await accounts.pick('codex', { availableOnly: true });
      assert.equal(picked, null);
      const none = await queue.lease({ nodeId: 'n1', unavailable });
      assert.equal(none, null);
      const held = await queue.holds([]);
      assert.equal(held.total, 2);
      for (const { id } of [strict, soft]) {
        const waiting = await t.services.jobs.get(id);
        assert.equal(waiting.accountId, account.id);
        assert.equal(waiting.attempts, 0);
      }
    });

    describe('jobs every live node refuses', () => {
      it('leaves writing jobs with Git hooks to a node that can run them, and says why they wait', async () => {
        const { queue, projects, settings, jobs } = t.services;
        const plain = await join('plain', 'member');
        const isolated = await join('isolated', 'member');
        await settings.update('gitPolicy', {
          prePush: [{ command: ['npm', 'run', 'lint'] }],
        });
        await projects.update(project.id, { pushBranches: true });
        const hooked = await enqueue('hooked');
        const review = await enqueue('read only', { mode: 'ro' });
        /**
         * @param {string} nodeId @param {boolean} [noGitHooks]
         * @returns {Promise<LeasedJob | null>} The leased job, or null.
         */
        const poll = (nodeId, noGitHooks) =>
          queue.lease({
            nodeId,
            unavailable: {},
            noFileProjects: true,
            satelliteReady: () => true,
            pendingTerms: ['ready:codex'],
            noGitHooks,
          });

        const other = await poll('plain', true);
        assert.equal(
          other?.id,
          review.id,
          'jobs without hooks still run there'
        );
        const none = await poll('plain', true);
        assert.equal(none, null);
        const reason =
          'no matching node has the agent user that Git hooks need';
        const held = await queue.holds([plain]);
        assert.deepEqual(held, { total: 1, reasons: { [reason]: 1 } });
        const hold = await queue.jobHold(hooked.id, [plain]);
        assert.equal(hold, reason);

        const both = await queue.holds([plain, isolated]);
        assert.equal(both.total, 0, 'another node may still take it');
        const waiting = await jobs.get(hooked.id);
        assert.equal(waiting.attempts, 0);
        const leased = await poll('isolated', false);
        assert.equal(leased?.id, hooked.id);
        await queue.fail(hooked.id, leased.leaseToken, { error: 'x' });

        // A project of its own can do without the hooks of every other one.
        await projects.update(project.id, {
          providerOverrides: { gitPolicy: { prePush: [] } },
        });
        const free = await enqueue('without');
        const taken = await poll('plain', true);
        assert.equal(taken?.id, free.id);
        await projects.update(project.id, {
          providerOverrides: { gitPolicy: { repoPrePush: true } },
        });
        await enqueue('repository hook');
        const refused = await poll('plain', true);
        assert.equal(refused, null);
        const older = await poll('plain');
        assert.equal(
          older?.title,
          'repository hook',
          'an older node as before'
        );

        // A satellite reads the global policy from its own settings.
        await join('sat', 'satellite');
        await projects.update(project.id, { providerOverrides: {} });
        const own = await enqueue('satellite settings');
        const run = await poll('sat', true);
        assert.equal(run?.id, own.id);
      });

      it('says the same in any order when one node lacks the model and one the agent user', async () => {
        const { queue, projects, settings } = t.services;
        const bare = await join('bare', 'member');
        const modelled = await join('modelled', 'member');
        await settings.update('swarm', {
          nodeModels: [
            { nodeId: 'modelled', provider: 'ollama', model: 'qwen:8b' },
          ],
        });
        await settings.update('gitPolicy', {
          prePush: [{ command: ['npm', 'run', 'lint'] }],
        });
        await projects.update(project.id, { pushBranches: true });
        const job = await enqueue('local', { provider: 'ollama' });
        const ask = { unavailable: {} };
        await queue.lease({ ...ask, nodeId: 'modelled', noGitHooks: true });
        await queue.lease({ ...ask, nodeId: 'bare' });

        const reason =
          'no matching node has both a model for Ollama (local) and the agent user that Git hooks need';
        for (const nodes of [
          [bare, modelled],
          [modelled, bare],
        ]) {
          const hold = await queue.jobHold(job.id, nodes);
          assert.equal(hold, reason);
        }
        const without = await queue.jobHold(job.id, [modelled]);
        assert.equal(
          without,
          'no matching node has the agent user that Git hooks need'
        );
        const unmodelled = await queue.jobHold(job.id, [bare]);
        assert.equal(
          unmodelled,
          'no online node has a model for Ollama (local)'
        );
      });

      it('says why a failover pin waits on a satellite without a usable account', async () => {
        const { queue, accounts, jobs } = t.services;
        const satellite = await join('sat', 'satellite');
        const pin = await reviewedAccount(t.services, {
          provider: 'codex',
          label: 'primary',
          authKind: 'api_key',
          secret: 'test',
        });
        const job = await enqueue('soft', {
          accountId: pin.id,
          accountFailover: true,
        });
        const reason = 'no node has a usable account for this pin';
        /**
         * @param {readonly string[] | undefined} terms @param {Record<string,string>} [unavailable]
         * @returns {Promise<LeasedJob | null>}
         */
        const poll = (terms, unavailable = {}) => {
          const pendingTerms = terms && [...terms];
          return queue.lease({
            nodeId: 'sat',
            noFileProjects: true,
            unavailable,
            pendingTerms,
            satelliteReady: satelliteReadiness(pendingTerms).satelliteReady,
          });
        };
        const unknown = await queue.holds([satellite]);
        assert.equal(unknown.total, 0, 'it has not asked for work yet');
        for (const [pendingTerms, unavailable] of /** @type {const} */ ([
          [[], {}],
          [undefined, {}],
          [[], { codex: 'is signed out' }],
        ])) {
          const refused = await poll(pendingTerms, unavailable);
          assert.equal(refused, null);
          const held = await queue.holds([satellite]);
          assert.deepEqual(held, { total: 1, reasons: { [reason]: 1 } });
          const hold = await queue.jobHold(job.id, [satellite]);
          assert.equal(hold, reason);
        }
        await poll(['codex', 'codex:theirs']);
        const terms = await queue.holds([satellite]);
        assert.deepEqual(terms.reasons, {
          'OpenAI Codex account terms need review on its node': 1,
        });

        const member = await join('member', 'member');
        const both = await queue.holds([satellite, member]);
        assert.equal(both.total, 0, 'another node may still take it');

        const leased = await poll(['ready:codex:theirs']);
        assert.equal(leased?.id, job.id);
        const after = await queue.jobHold(job.id, [satellite]);
        assert.equal(after, null);
        const current = await jobs.get(job.id);
        assert.equal(current.attempts, 0);
        const kept = await accounts.get(pin.id);
        assert.equal(kept.lastError, null);
      });

      it('says that the provider of a job is off on the satellite it waits for', async () => {
        const { queue, settings } = t.services;
        await settings.update('providers', { perplexity: { enabled: true } });
        const member = await join('member', 'member');
        const satellite = await join('sat', 'satellite');
        const job = await enqueue('research', {
          provider: 'perplexity',
          mode: 'ro',
          nodeAffinity: 'sat',
        });
        const refused = await queue.lease({
          nodeId: 'sat',
          noFileProjects: true,
          unavailable: { perplexity: 'is disabled' },
        });
        assert.equal(refused, null);
        const hold = await queue.jobHold(job.id, [member, satellite]);
        assert.equal(hold, 'Perplexity is disabled on sat');
      });

      it('says why Automatic waits when accounts are disabled and the CLI is signed out', async () => {
        const { queue, accounts, settings } = t.services;
        const node = await join('n1', 'member');
        const account = await reviewedAccount(t.services, {
          provider: 'codex',
          label: 'primary',
          authKind: 'api_key',
          secret: 'test',
        });
        await accounts.update(account.id, { enabled: false });
        const job = await enqueue('auto');
        const unavailable = { codex: 'is signed out' };
        const refused = await queue.lease({ nodeId: 'n1', unavailable });
        assert.equal(refused, null);
        const reason =
          'every managed OpenAI Codex account is disabled and its CLI is signed out';
        const held = await queue.holds([node]);
        assert.deepEqual(held, { total: 1, reasons: { [reason]: 1 } });
        const hold = await queue.jobHold(job.id, [node]);
        assert.equal(hold, reason);

        await settings.update('swarm', { fallbacks: ['claude'] });
        const routed = await queue.holds([node]);
        assert.equal(routed.total, 0, 'a fallback can run it');
        const leased = await queue.lease({ nodeId: 'n1', unavailable });
        assert.equal(leased?.provider, 'claude');
      });
    });

    it('holds an upgrade review without consuming a job attempt', async () => {
      const { accounts, queue, kv } = t.services;
      const account = await accounts.create({
        provider: 'codex',
        label: 'legacy',
        authKind: 'api_key',
        secret: 'test',
      });
      await reviewedAccount(t.services, {
        provider: 'codex',
        label: 'current',
        authKind: 'api_key',
        secret: 'test',
      });
      const job = await enqueue('waiting', {
        provider: 'codex',
        accountId: account.id,
      });
      const other = await enqueue('ready', { provider: 'codex' });
      const first = await queue.lease({ nodeId: 'n1' });
      assert.equal(first?.id, other.id);
      const waiting = await t.services.jobs.get(job.id);
      assert.equal(waiting.state, 'queued');
      assert.equal(waiting.attempts, 0);
      await kv.set('integration.terms', `codex:${account.id}`, {
        version: TERMS.codex.version,
      });
      const next = await queue.lease({ nodeId: 'n1' });
      assert.equal(next?.id, job.id);
    });

    it('holds the jobs of a provider whose every account waits for a reset', async () => {
      const accounts = t.services.accounts;
      const a = await reviewedAccount(t.services, {
        provider: 'claude',
        label: 'a',
        authKind: 'api_key',
        secret: 'test',
      });
      const b = await reviewedAccount(t.services, {
        provider: 'claude',
        label: 'b',
        authKind: 'api_key',
        secret: 'test',
      });
      const until = t.clock.now() + 3_600_000;
      await accounts.setCooldown(a.id, { until, error: 'usage limit' });
      const pinned = await enqueue('pinned', {
        provider: 'claude',
        accountId: a.id,
      });
      const free = await enqueue('free', { provider: 'claude' });
      const first = await t.services.queue.lease({ nodeId: 'n1' });
      assert.equal(first?.id, free.id);

      await accounts.setCooldown(b.id, { until, error: 'usage limit' });
      const codex = await enqueue('codex', { provider: 'codex' });
      await enqueue('held', { provider: 'claude' });
      const second = await t.services.queue.lease({ nodeId: 'n1' });
      assert.equal(second?.id, codex.id);
      const none = await t.services.queue.lease({ nodeId: 'n1' });
      assert.equal(none, null);

      t.clock.advance(3_600_000);
      const third = await t.services.queue.lease({ nodeId: 'n1' });
      assert.equal(third?.id, pinned.id);
    });
  },
  (services, created) => {
    t = services;
    project = created;
  }
);
