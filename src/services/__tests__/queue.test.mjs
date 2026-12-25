import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { satelliteReadiness } from '#cluster/lease-terms.mjs';
import { createProject, createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';
import { reviewedAccount } from '#test/terms.mjs';
import { TERMS } from '#web/lib/terms.mjs';

import { accountReasons } from '../queue/fallbacks.mjs';
import { runAgain } from '../queue/rerun.mjs';

/** @import { Project } from '../types.d.ts' */
/** @import { JobFailure } from '../queue/model-types.d.ts' */

const by = { by: 'tester' };

it('types a job failure kind', () => {
  // @ts-expect-error An unresolved FailureKind would allow any value.
  const kind = /** @satisfies {JobFailure['kind']} */ ('unknown');
  assert.equal(kind, 'unknown');
});

for (const driver of DRIVERS) {
  describe(`queue (${driver})`, () => {
    /** @type {Awaited<ReturnType<typeof createTestServices>>} */
    let t;
    /** @type {Project} */
    let project;

    beforeEach(async () => {
      t = await createTestServices({
        driver,
        queue: { leaseTtlMs: 60_000, backoffMs: () => 30_000 },
      });
      project = await createProject(t.services);
    });
    afterEach(() => t.cleanup());

    /**
     * @param {string} title
     * @param {Record<string, unknown>} [extra]
     */
    const enqueue = (title, extra = {}) =>
      t.services.queue.enqueue(
        { project: project.name, title, prompt: `do ${title}`, ...extra },
        by
      );

    /** @param {string[]} expected titles of queued jobs in scheduling order */
    const expectOrder = async expected => {
      const jobs = await t.services.queue.list({ state: 'queued' });
      assert.deepEqual(
        jobs.map(job => job.title),
        expected
      );
    };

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

    it('resolves job, project, node and swarm targets in order', async () => {
      const { settings, projects, queue } = t.services;
      await settings.update('swarm', {
        provider: 'codex',
        model: 'base',
        effort: 'low',
        nodeModels: [
          { nodeId: 'n1', provider: 'codex', model: 'node', effort: 'medium' },
        ],
      });
      const queued = await enqueue('unpinned');
      assert.equal(queued.model, 'base');
      assert.equal(queued.effort, 'low');
      const leased = await queue.lease({ nodeId: 'n1' });
      assert.equal(leased?.model, 'node');
      assert.equal(leased?.effort, 'medium');
      await projects.update(project.id, {
        providerOverrides: { codex: { model: 'project', effort: 'high' } },
      });
      const inherited = await enqueue('pinned', { nodeAffinity: 'n1' });
      assert.equal(inherited.model, 'project');
      assert.equal(inherited.effort, 'high');
      const explicit = await enqueue('custom', {
        nodeAffinity: 'n1',
        model: 'other:custom',
        effort: 'low',
      });
      assert.equal(explicit.model, 'other:custom');
      assert.equal(explicit.effort, 'low');
      await assert.rejects(
        enqueue('bad', { effort: 'max' }),
        /Unsupported effort/
      );
      await assert.rejects(
        queue.setModel(explicit.id, { provider: 'grok', effort: 'low' }, by),
        /Unsupported effort/
      );
      await assert.rejects(settings.update('swarm', { effort: 'xhigh' }));
    });

    for (const { patch, base, node } of [
      {
        patch: /** @type {const} */ ({ effort: 'high' }),
        base: { model: 'base-model', effort: 'high' },
        node: { model: 'node-model', effort: 'high' },
      },
      {
        patch: /** @type {const} */ ({ provider: 'codex', model: 'new-model' }),
        base: { model: 'new-model', effort: 'low' },
        node: { model: 'new-model', effort: 'medium' },
      },
    ]) {
      it(`preserves each queued target on a partial ${Object.keys(patch).at(-1)} edit`, async () => {
        const { settings, queue } = t.services;
        await settings.update('swarm', {
          provider: 'codex',
          model: 'base-model',
          effort: 'low',
          nodeModels: [
            {
              nodeId: 'n1',
              provider: 'codex',
              model: 'node-model',
              effort: 'medium',
            },
          ],
        });
        const job = await enqueue('edit target');
        await settings.update('swarm', { nodeModels: [] });
        const edited = await queue.setModel(job.id, patch, {
          ...by,
          partial: true,
        });
        assert.deepEqual({ model: edited.model, effort: edited.effort }, base);
        const leased = await queue.lease({ nodeId: 'n1' });
        assert.deepEqual(
          { model: leased?.model, effort: leased?.effort },
          node
        );
      });
    }

    for (const existing of [false, true]) {
      it(`resets newly configured node models with saved targets: ${existing}`, async () => {
        const { settings, queue } = t.services;
        const node = {
          nodeId: 'n1',
          provider: 'codex',
          model: 'new',
          effort: 'high',
        };
        await settings.update('swarm', {
          provider: 'codex',
          model: 'base',
          effort: 'low',
          nodeModels: existing ? [{ ...node, nodeId: 'n2' }] : [],
        });
        const job = await enqueue('reset');
        await settings.update('swarm', { nodeModels: [node] });
        await queue.setModel(job.id, { model: null }, { ...by, partial: true });
        const leased = await queue.lease({ nodeId: 'n1' });
        assert.equal(leased?.model, 'new');
        assert.equal(leased?.effort, 'low');
      });
    }

    it('puts the swarm’s level before a provider’s own, after the job, project and node', async () => {
      const { settings, projects } = t.services;
      await settings.update('providers', {
        codex: { preferredModels: ['gpt-5.5'], defaultEffort: 'high' },
      });
      const unset = await enqueue('unset', { provider: 'codex' });
      assert.deepEqual([unset.model, unset.effort], ['gpt-5.5', 'high']);
      await settings.update('swarm', {
        provider: 'codex',
        effort: 'low',
        nodeModels: [{ nodeId: 'n1', provider: 'codex', effort: 'medium' }],
      });
      const inSwarm = await enqueue('swarm');
      assert.equal(inSwarm.effort, 'low');
      const onNode = await enqueue('node', { nodeAffinity: 'n1' });
      assert.equal(onNode.effort, 'medium');
      const own = await enqueue('own', { effort: 'high' });
      assert.equal(own.effort, 'high');
      const bare = await enqueue('bare', { model: 'gpt-5.4', effort: null });
      assert.equal(bare.effort, null);
      await projects.update(project.id, {
        providerOverrides: { codex: { effort: 'medium' } },
      });
      const inProject = await enqueue('project');
      assert.equal(inProject.effort, 'medium');
    });

    it('leaves out a provider’s default level where the model lacks it', async () => {
      const { settings } = t.services;
      await settings.update('providers', {
        claude: { defaultEffort: 'xhigh' },
      });
      const haiku = await enqueue('haiku', {
        provider: 'claude',
        model: 'claude-haiku-4-5',
      });
      assert.equal(haiku.effort, null);
      const opus = await enqueue('opus', { provider: 'claude' });
      assert.equal(opus.effort, 'xhigh');
    });

    it('passes over a set level that a job’s own model lacks', async () => {
      const { settings } = t.services;
      await settings.update('providers', {
        claude: { defaultEffort: 'high' },
      });
      await settings.update('swarm', { provider: 'claude', effort: 'xhigh' });
      const older = await enqueue('older', { model: 'claude-opus-4-6' });
      assert.equal(older.effort, 'high');
      const none = await enqueue('none', { model: 'claude-haiku-4-5' });
      assert.equal(none.effort, null);
      await assert.rejects(
        enqueue('asked', { model: 'claude-opus-4-6', effort: 'xhigh' }),
        /effort xhigh not supported/
      );
    });

    it('resolves the level a queued job edit leaves out', async () => {
      const { settings, queue } = t.services;
      const job = await enqueue('queued', {
        provider: 'claude',
        model: 'claude-opus-5-5',
        effort: 'low',
      });
      await settings.update('providers', {
        claude: { defaultEffort: 'max' },
      });
      const next = await queue.setModel(
        job.id,
        { provider: 'claude', model: 'claude-opus-5-5' },
        by
      );
      assert.equal(next.effort, 'max');
    });

    const haiku = { providerOverrides: { claude: 'claude-haiku-4-5' } };
    const high = { fallbacks: ['claude'], fallbackEfforts: { claude: 'high' } };
    const incompatible = /effort high not supported by claude-haiku-4-5/;

    const opus = { provider: 'claude', model: 'opus', effort: 'high' };

    it('rejects a node model that inherits unsupported swarm effort without fallbacks', async () => {
      const { settings } = t.services;
      await settings.update('swarm', opus);
      await assert.rejects(
        settings.update('swarm', {
          nodeModels: [
            {
              nodeId: 'n1',
              provider: 'claude',
              model: 'claude-haiku-4-5',
              effort: null,
            },
          ],
        }),
        incompatible
      );
      const job = await enqueue('unpinned');
      assert.equal(job.model, 'opus');
      assert.equal(job.effort, 'high');
    });

    it('checks existing project models when swarm effort changes without fallbacks', async () => {
      const { settings, projects } = t.services;
      await projects.update(project.id, haiku);
      await assert.rejects(settings.update('swarm', opus), incompatible);
    });

    it('checks preferred models against inherited effort without fallbacks', async () => {
      const { settings } = t.services;
      await settings.update('swarm', opus);
      await assert.rejects(
        settings.update('providers', {
          claude: { preferredModels: ['claude-haiku-4-5'] },
        }),
        incompatible
      );
    });

    it('allows pauses, unrelated routing edits and independent repairs after an upgrade', async () => {
      const { settings, projects } = t.services;
      await settings.update('swarm', opus);
      await t.store.run(
        'UPDATE projects SET provider_overrides = ? WHERE id = ?',
        [JSON.stringify(haiku.providerOverrides), project.id]
      );

      const paused = await settings.update('swarm', { maxConcurrentJobs: 0 });
      assert.equal(paused.value.maxConcurrentJobs, 0);
      await settings.update('providers', {
        codex: { preferredModels: ['gpt-4.1'] },
      });
      const protectedProject = await projects.update(project.id, {
        providerOverrides: {
          ...haiku.providerOverrides,
          protectedBranches: ['main'],
        },
      });
      assert.deepEqual(protectedProject.providerOverrides.protectedBranches, [
        'main',
      ]);

      await t.store.run('UPDATE settings SET value = ? WHERE key = ?', [
        JSON.stringify({
          codex: { preferredModels: ['gpt-4.1'] },
          claude: { preferredModels: ['claude-haiku-4-5'] },
        }),
        'providers',
      ]);
      await settings.update('providers', {
        claude: { preferredModels: ['opus'] },
      });
      await projects.update(project.id, {
        providerOverrides: { claude: 'opus' },
      });
      const job = await enqueue('after repair');
      assert.equal(job.model, 'opus');
      assert.equal(job.effort, 'high');
    });

    for (const swarmFirst of [true, false]) {
      it(`validates a routing batch with ${swarmFirst ? 'swarm' : 'providers'} first`, async () => {
        const { settings } = t.services;
        await settings.update('providers', {
          codex: { preferredModels: ['gpt-5.4'] },
          claude: { preferredModels: ['claude-haiku-4-5'] },
        });
        await settings.update('swarm', { provider: 'codex', effort: 'high' });

        const swarm = { provider: 'claude' };
        const providers = {
          codex: { preferredModels: ['gpt-4.1'] },
          claude: { preferredModels: ['opus'] },
        };
        await settings.updateMany(
          swarmFirst ? { swarm, providers } : { providers, swarm }
        );
        const job = await enqueue('after switch');
        assert.equal(job.provider, 'claude');
        assert.equal(job.model, 'opus');
        assert.equal(job.effort, 'high');
      });
    }

    it('checks fallback effort changes that only affect a project', async () => {
      const { settings } = t.services;
      await settings.update('swarm', {
        fallbacks: ['claude:claude-haiku-4-5'],
        fallbackEfforts: { 'claude:claude-haiku-4-5': null },
      });
      await t.services.projects.update(project.id, {
        providerOverrides: { claude: { model: 'opus', effort: 'high' } },
      });

      await assert.rejects(
        settings.update(
          'swarm',
          {
            fallbacks: ['claude:claude-haiku-4-5'],
            fallbackEfforts: {},
          },
          { replace: true }
        ),
        incompatible
      );
    });

    it('checks project models against inherited node effort on create and update', async () => {
      const { settings, projects } = t.services;
      await settings.update('swarm', {
        nodeModels: [
          { nodeId: 'n1', provider: 'claude', model: 'opus', effort: 'high' },
        ],
      });
      await assert.rejects(
        projects.create({
          name: 'invalid',
          sourceKind: 'path',
          source: '/srv/invalid',
          ...haiku,
        }),
        incompatible
      );
      await assert.rejects(projects.update(project.id, haiku), incompatible);
      const current = await projects.get(project.id);
      assert.deepEqual(current.providerOverrides, {});
    });

    for (const create of [false, true]) {
      it(
        `rechecks fallback effort after a concurrent project ${create ? 'creation' : 'update'}`,
        { skip: driver === 'sqlite' && 'sqlite serializes writes' },
        async () => {
          const { settings, projects } = t.services;
          const validated = Promise.withResolvers();
          const resume = Promise.withResolvers();
          settings.registerValidator(async section => {
            if (section === 'swarm') {
              validated.resolve(undefined);
              await resume.promise;
            }
          });
          const saving = create
            ? settings.updateMany({ swarm: high })
            : settings.update('swarm', high);
          await validated.promise;
          let target;
          try {
            if (create) {
              target = await projects.create({
                name: 'concurrent',
                sourceKind: 'path',
                source: '/srv/concurrent',
                ...haiku,
              });
            } else {
              target = await projects.update(project.id, haiku);
            }
          } finally {
            resume.resolve(undefined);
          }
          await assert.rejects(saving, incompatible);
          for (const provider of ['claude', 'codex', 'ollama']) {
            const job = await enqueue(provider, {
              project: target.id,
              provider,
              ...(provider === 'ollama' && { model: 'qwen:8b' }),
            });
            assert.equal(job.provider, provider);
          }
        }
      );
    }

    it('validates provider-only fallback effort against project and node models on save', async () => {
      const { settings, projects } = t.services;
      await assert.rejects(
        settings.update('swarm', {
          ...high,
          nodeModels: [
            { nodeId: 'n1', provider: 'claude', model: 'claude-haiku-4-5' },
          ],
        }),
        incompatible
      );
      const job = await enqueue('edit');
      await projects.update(project.id, haiku);
      await assert.rejects(settings.update('swarm', high), incompatible);
      await assert.rejects(
        t.services.queue.setModel(
          job.id,
          { provider: 'claude', effort: 'high' },
          by
        ),
        incompatible
      );
      await assert.rejects(
        enqueue('bad', { provider: 'claude', effort: 'high' }),
        incompatible
      );
    });

    for (const rejected of [false, true]) {
      for (const alternative of [false, true]) {
        it(`handles incompatible effort after ${rejected ? 'model rejection' : 'provider outage'} with ${alternative ? 'another fallback' : 'no fallback left'}`, async () => {
          const { settings, queue, jobs } = t.services;
          await settings.update(
            'swarm',
            alternative
              ? { ...high, fallbacks: ['claude', 'claude:opus'] }
              : high
          );
          const first = await enqueue('stale fallback');
          const good = await enqueue('healthy', { provider: 'grok' });
          // Older releases allowed incompatible defaults to be stored.
          await t.store.run(
            'UPDATE projects SET provider_overrides = ? WHERE id = ?',
            [JSON.stringify(haiku.providerOverrides), project.id]
          );
          await assert.rejects(enqueue('invalid fallback'), incompatible);
          if (rejected) {
            const lease = await queue.lease({ nodeId: 'n1' });
            const failed = await queue.fail(
              first.id,
              String(lease?.leaseToken),
              { error: 'unknown model old' }
            );
            assert.equal(failed.state, alternative ? 'queued' : 'parked');
          }
          const next = await queue.lease({
            nodeId: 'n1',
            unavailable: rejected ? {} : { codex: 'offline' },
          });
          if (alternative) {
            assert.equal(next?.id, first.id);
            assert.equal(next.model, 'opus');
            assert.match(next.metadata.fallback.reason, incompatible);
          } else {
            assert.equal(next?.id, good.id);
            const parked = await jobs.get(first.id);
            assert.equal(parked.state, 'parked');
            assert.match(String(parked.error), incompatible);
          }
        });
      }
    }

    it('isolates malformed target snapshots from later jobs', async () => {
      const bad = await enqueue('bad snapshot');
      const invalid = await enqueue('bad model');
      const good = await enqueue('healthy');
      await t.store.run('UPDATE jobs SET node_targets = ? WHERE id = ?', [
        '{}',
        bad.id,
      ]);
      await t.store.run('UPDATE jobs SET node_targets = ? WHERE id = ?', [
        JSON.stringify({ nodes: [], base: { model: {}, effort: null } }),
        invalid.id,
      ]);
      const lease = await t.services.queue.lease({ nodeId: 'n1' });
      assert.equal(lease?.id, good.id);
      const parked = await t.services.jobs.get(bad.id);
      assert.equal(parked.state, 'parked');
      assert.match(String(parked.error), /Check job target/);
    });

    it('applies the fallback target’s own effort', async () => {
      await t.services.settings.update('swarm', {
        fallbacks: ['claude:opus'],
        fallbackEfforts: { 'claude:opus': 'max' },
      });
      await enqueue('reroute', { provider: 'codex', effort: 'low' });
      const leased = await t.services.queue.lease({
        nodeId: 'n1',
        unavailable: { codex: 'offline' },
      });
      assert.equal(leased?.model, 'opus');
      assert.equal(leased?.effort, 'max');
    });

    it('enqueues with defaults from settings and the project', async () => {
      await t.services.settings.update('swarm', {
        provider: 'opencode',
        model: 'x/y',
        maxAttempts: 4,
        defaultMode: 'ro',
      });
      await t.services.projects.update(project.id, { defaultBranch: 'main' });
      const job = await enqueue('first');
      assert.match(job.id, /^j_/);
      assert.equal(job.state, 'queued');
      assert.equal(job.provider, 'opencode');
      assert.equal(job.model, 'x/y');
      assert.equal(job.maxAttempts, 4);
      assert.equal(job.mode, 'ro');
      assert.equal(job.baseRef, 'main');
      assert.equal(job.createdBy, 'tester');
      assert.equal(job.attempts, 0);
      assert.equal(/** @type {any} */ (job).leaseToken, undefined);
      const [queued] = t.eventsOf('job.queued');
      assert.equal(queued?.subjectId, job.id);
      assert.equal(queued?.data.title, 'first');
    });

    it('checks resolved enqueue targets against the effective job role', async () => {
      const { settings } = t.services;
      const provider = 'perplexity';
      await settings.update('providers', { perplexity: { enabled: true } });
      const compatible = 'anthropic/claude-sonnet-5';
      for (const [input, reason] of /** @type {const} */ ([
        [{ provider }, /cannot call tools/],
        [{ provider, mode: 'rw', model: 'sonar-pro' }, /cannot call tools/],
        [{ provider, kind: 'review' }, /cannot read a worktree/],
        [{ provider: 'ollama' }, /needs a model/],
        [{ provider: 'mlx', mode: 'ro' }, /needs a model/],
      ])) {
        await assert.rejects(enqueue('invalid', input), reason);
      }
      await settings.update('swarm', {
        defaultMode: 'ro',
        nodeModels: [{ nodeId: 'n1', provider, model: 'sonar-pro' }],
      });
      await settings.update('providers', {
        perplexity: { preferredModels: [compatible] },
      });
      await assert.rejects(
        enqueue('invalid node', { provider, mode: 'rw' }),
        /cannot call tools/
      );
      await expectOrder([]);
      const research = await enqueue('research', {
        provider,
        nodeAffinity: 'n1',
      });
      assert.equal(research.mode, 'ro');
      assert.equal(research.model, 'sonar-pro');
      const coding = await enqueue('coding', {
        provider,
        mode: 'rw',
        model: compatible,
      });
      assert.equal(coding.model, compatible);
    });

    it('checks resolved model switches against the queued job role', async () => {
      const { queue, settings } = t.services;
      const parent = await enqueue('parent', {
        metadata: { commit: 'a'.repeat(40) },
      });
      const provider = 'perplexity';
      await settings.update('providers', { perplexity: { enabled: true } });
      const compatible = 'anthropic/claude-sonnet-5';
      for (const kind of ['review', 'agent']) {
        const job = await enqueue(kind, {
          kind,
          mode: 'ro',
          parentId: kind === 'review' ? parent.id : undefined,
        });
        if (kind === 'review') {
          for (const model of [null, 'sonar-pro']) {
            await assert.rejects(
              queue.setModel(job.id, { provider, model }, by),
              /cannot read a worktree/
            );
            const jobs = await queue.list();
            assert.equal(
              jobs.find(item => item.id === job.id)?.provider,
              job.provider
            );
          }
          await settings.update('swarm', {
            nodeModels: [{ nodeId: 'n1', provider, model: 'sonar-pro' }],
          });
          await settings.update('providers', {
            perplexity: { preferredModels: [compatible] },
          });
          await assert.rejects(
            queue.setModel(job.id, { provider }, by),
            /cannot read a worktree/
          );
          await settings.update('providers', {
            perplexity: { preferredModels: [] },
          });
        } else {
          const research = await queue.setModel(job.id, { provider }, by);
          assert.equal(research.model, 'sonar-pro');
        }
        const changed = await queue.setModel(
          job.id,
          { provider, model: compatible },
          by
        );
        assert.equal(changed.model, compatible);
      }
    });

    it('pins a branchless parent and keeps an explicit parent over a destination owner', async () => {
      const commit = 'a'.repeat(40);
      const parent = await enqueue('parent', { metadata: { commit } });
      const review = await enqueue('review', {
        kind: 'review',
        parentId: parent.id,
        baseRef: 'main',
      });
      assert.equal(review.baseRef, commit);
      assert.equal(review.metadata.reviewCommit, commit);
      assert.equal(review.mode, 'ro');
      await enqueue('owner', { branch: 'other' });
      const fix = await enqueue('fix', {
        parentId: parent.id,
        branch: 'other',
      });
      assert.equal(fix.metadata.fixOf, parent.id);
      assert.equal(fix.metadata.fixCommit, commit);
      assert.equal(fix.branch, 'other');
    });

    it('continues a check repair from the target instead of the failing commit', async () => {
      const repair = await enqueue('repair', {
        baseRef: 'c'.repeat(40),
        metadata: {
          commit: 'a'.repeat(40),
          repairFrom: 'b'.repeat(40),
          targetBranch: 'release',
        },
      });
      const fix = await enqueue('fix', { parentId: repair.id });
      assert.equal(fix.metadata.fixOf, repair.id);
      assert.equal(fix.baseRef, 'release');
    });

    it('rejects writable parent reviews and explicit review destinations', async () => {
      const parent = await enqueue('parent');
      const review = { kind: 'review', parentId: parent.id };
      const branch = 'review-output';
      for (const options of [
        { mode: 'rw', branch },
        { mode: 'rw' },
        { branch },
      ]) {
        await assert.rejects(
          enqueue('review', { ...review, ...options }),
          /read-only.*output branch/
        );
      }
      await expectOrder(['parent']);
    });

    it('links branch continuations and review blockers to the reviewed job', async () => {
      const work = await enqueue('work', {
        metadata: { commit: 'b'.repeat(40) },
        branch: 'feature',
        baseRef: 'main',
      });
      const review = await enqueue('review', {
        kind: 'review',
        mode: 'ro',
        parentId: work.id,
      });
      assert.equal(review.baseRef, work.metadata.commit);
      for (const options of [
        { branch: 'feature' },
        { parentId: review.id },
        { baseRef: 'feature' },
      ]) {
        const fix = await enqueue('fix', options);
        assert.equal(fix.parentId, work.id);
        assert.equal(fix.metadata.fixOf, work.id);
        assert.equal(fix.metadata.fixBranch, 'feature');
        assert.equal(fix.branch, null);
        assert.equal(fix.baseRef, 'main');
      }
    });

    it('records review completions and derives blocker status from the full result', async () => {
      const parent = await enqueue('parent');
      const first = await t.services.queue.lease({ nodeId: 'n1' });
      assert.ok(first);
      await t.services.queue.complete(parent.id, first.leaseToken, {});
      const review = await enqueue('review', {
        kind: 'review',
        parentId: parent.id,
        metadata: { mergeReport: ['ok'] },
      });
      const lease = await t.services.queue.lease({ nodeId: 'n1' });
      assert.ok(lease);
      const done = await t.services.queue.complete(
        review.id,
        lease.leaseToken,
        {
          resultSummary: 'APPROVED',
          resultText: 'APPROVED',
          metadata: {
            mergeReport: ['ok'],
            reviewBlocked: false,
            mergeSource: 'fake',
          },
        }
      );
      const enrolled = await t.services.kv.keys('merge.reviews');
      assert.equal(enrolled.length, 1);
      assert.deepEqual(done.metadata.mergeReport, ['ok']);
      assert.equal(done.metadata.reviewBlocked, false);
    });
    it('rejects protected job branches independently of baseRef', async () => {
      await t.services.projects.update(project.id, {
        defaultBranch: 'trunk',
        providerOverrides: { protectedBranches: ['prod', 'stable/*'] },
      });
      for (const branch of [
        'main',
        'MASTER',
        'release/v1',
        'trunk',
        'refs/heads/trunk',
        'prod',
        'stable/v2',
      ]) {
        await assert.rejects(
          enqueue('x', { branch, baseRef: 'topic' }),
          /protected/
        );
      }
    });

    it('validates input and the project', async () => {
      await assert.rejects(enqueue(''), { code: 'E_INVALID' });
      await assert.rejects(
        t.services.queue.enqueue(
          { project: 'missing', title: 'x', prompt: 'y' },
          by
        ),
        {
          code: 'E_NOT_FOUND',
        }
      );
      await assert.rejects(enqueue('x', { parentId: 'j_nope' }), {
        code: 'E_INVALID',
      });
      await assert.rejects(enqueue('x', { branch: '-rf' }), {
        code: 'E_INVALID',
      });
    });

    it('orders by priority, then rank, then creation', async () => {
      await enqueue('a');
      await enqueue('b');
      await enqueue('urgent', { priority: 5 });
      await enqueue('c');
      await enqueue('low', { priority: -1 });
      await expectOrder(['urgent', 'a', 'b', 'c', 'low']);
      const listed = await t.services.queue.list({ state: 'queued' });
      assert.deepEqual(
        listed.map(job => job.position),
        [1, 2, 3, 4, 5]
      );
    });

    it('lists held jobs first, then queued ones in run order, then parked ones', async () => {
      const leased = await enqueue('leased', { priority: -5 });
      await t.services.queue.lease({ nodeId: 'n1' });
      const held = await enqueue('held', { priority: 50 });
      await t.services.queue.park(held.id, by);
      await enqueue('normal');
      await enqueue('urgent', { priority: 10 });
      const listed = await t.services.queue.list();
      assert.deepEqual(
        listed.map(job => [job.title, job.state, job.position]),
        [
          ['leased', 'leased', undefined],
          ['urgent', 'queued', 1],
          ['normal', 'queued', 2],
          ['held', 'parked', undefined],
        ]
      );
      assert.equal(listed[0]?.id, leased.id);
    });

    it('searches the queue and keeps the positions of the whole queue', async () => {
      for (const title of ['lint', 'Build docs', 'test', 'build site']) {
        await enqueue(title);
      }

      const found = await t.services.queue.list({ q: 'BUILD' });
      assert.deepEqual(
        found.map(job => [job.title, job.position]),
        [
          ['Build docs', 2],
          ['build site', 4],
        ]
      );
    });

    it('moves jobs up, down, to the top and to the bottom', async () => {
      const a = await enqueue('a');
      const b = await enqueue('b');
      const c = await enqueue('c');
      await t.services.queue.move(c.id, 'up', by);
      await expectOrder(['a', 'c', 'b']);
      await t.services.queue.move(c.id, 'top', by);
      await expectOrder(['c', 'a', 'b']);
      await t.services.queue.move(c.id, 'bottom', by);
      await expectOrder(['a', 'b', 'c']);
      await t.services.queue.move(a.id, 'down', by);
      await expectOrder(['b', 'a', 'c']);
      await t.services.queue.move(b.id, 'up', by);
      await expectOrder(['b', 'a', 'c']);
      const moved = t.eventsOf('job.moved');
      assert.equal(moved.length, 4);
      assert.equal(moved[0]?.data.to, 'up');
    });

    it('takes the neighbour priority when a move crosses a priority boundary', async () => {
      await enqueue('high', { priority: 10 });
      const normal = await enqueue('normal');
      const low = await enqueue('low', { priority: -5 });
      const up = await t.services.queue.move(normal.id, 'up', by);
      assert.equal(up.priority, 10);
      await expectOrder(['normal', 'high', 'low']);
      const down = await t.services.queue.move(normal.id, 'bottom', by);
      assert.equal(down.priority, -5);
      await expectOrder(['high', 'low', 'normal']);
      await t.services.queue.move(low.id, 'down', by);
      await expectOrder(['high', 'normal', 'low']);
    });

    it('renumbers ranks when the gap between neighbours runs out', async () => {
      const jobs = [];
      for (const title of ['a', 'b', 'c']) {
        const job = await enqueue(title);
        jobs.push(job);
      }
      const last = /** @type {(typeof jobs)[number]} */ (jobs.at(-1));
      // Repeatedly squeezing the last job between the first two halves the gap
      // each time.
      for (let i = 0; i < 60; i++) {
        await t.services.queue.move(last.id, 'top', by);
        await t.services.queue.move(last.id, 'down', by);
      }
      await expectOrder(['a', 'c', 'b']);
      const listed = await t.services.queue.list({ state: 'queued' });
      const ranks = listed.map(job => job.rank);
      assert.ok(
        ranks[1] - ranks[0] > 1e-6 && ranks[2] - ranks[1] > 1e-6,
        String(ranks)
      );
    });

    it('refuses to move or re-prioritise jobs that are not queued', async () => {
      const job = await enqueue('a');
      await t.services.queue.cancel(job.id, by);
      await assert.rejects(t.services.queue.move(job.id, 'up', by), {
        code: 'E_CONFLICT',
      });
      await assert.rejects(t.services.queue.setPriority(job.id, 3, by), {
        code: 'E_CONFLICT',
      });
      await assert.rejects(
        t.services.queue.move(job.id, /** @type {any} */ ('sideways'), by),
        { code: 'E_INVALID' }
      );
    });

    it('sets priority and places the job at the end of its new priority', async () => {
      await enqueue('x', { priority: 3 });
      const a = await enqueue('a');
      await enqueue('b');
      const updated = await t.services.queue.setPriority(a.id, 3, by);
      assert.equal(updated.priority, 3);
      await expectOrder(['x', 'a', 'b']);
      await assert.rejects(t.services.queue.setPriority(a.id, 5000, by), {
        code: 'E_INVALID',
      });
    });

    it('seeks past the saved queue position after reprioritization and removal', async () => {
      const first = await enqueue('first', { priority: 5 });
      const second = await enqueue('second');
      const queue = t.services.queue;
      const head = await queue.page({ limit: 1 });
      assert.ok(head.next);
      const forged = Buffer.from(head.next, 'base64url');
      forged.writeUInt8(forged.readUInt8() ^ 1);
      await assert.rejects(
        queue.page({ after: forged.toString('base64url') }),
        { code: 'E_INVALID_CONTINUATION' }
      );
      const query = { after: head.next, limit: 1 };
      await queue.setPriority(first.id, -1, by);
      const moved = await queue.page(query);
      assert.equal(moved.jobs[0]?.id, second.id);
      await queue.cancel(first.id, by);
      const removed = await queue.page(query);
      assert.equal(removed.jobs[0]?.id, second.id);
      assert.equal(removed.next, null);
      await assert.rejects(queue.page({ after: 'bad!' }), {
        code: 'E_INVALID_CONTINUATION',
      });
    });

    it('keeps the filtered queue counts when a later page becomes empty', async () => {
      await enqueue('build first', { priority: 5 });
      const second = await enqueue('build second');
      await enqueue('lint');
      const { queue } = t.services;
      const query = { q: 'build', limit: 1 };
      const head = await queue.page(query);
      assert.ok(head.next);
      await queue.cancel(second.id, by);
      const page = await queue.page({ ...query, after: head.next });
      assert.deepEqual(page, { jobs: [], total: 1, waiting: 1, next: null });
    });

    it('clears queued jobs, optionally of one project only', async () => {
      const other = await createProject(t.services, 'other');
      await enqueue('a');
      await enqueue('b');
      const keep = await t.services.queue.enqueue(
        { project: other.id, title: 'c', prompt: 'p' },
        by
      );
      const leased = await t.services.queue.lease({ nodeId: 'n1' });
      assert.ok(leased);
      const result = await t.services.queue.clear(
        { project: project.name },
        by
      );
      assert.equal(result.cancelled, 1);
      await expectOrder(['c']);
      const stillLeased = await t.services.jobs.get(leased.id);
      assert.equal(stillLeased.state, 'leased');
      const [cleared] = t.eventsOf('queue.cleared');
      assert.equal(cleared?.data.count, 1);
      const all = await t.services.queue.clear({}, by);
      assert.deepEqual(all.ids, [keep.id]);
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

    it('enqueues a local job whose model comes only from a node', async () => {
      const { queue, settings } = t.services;
      await settings.update('swarm', {
        nodeModels: [{ nodeId: 'n1', provider: 'ollama', model: 'qwen:8b' }],
      });
      const job = await enqueue('node model', { provider: 'ollama' });
      assert.equal(job.model, null);
      const switched = await queue.setModel(job.id, { provider: 'ollama' }, by);
      assert.equal(switched.provider, 'ollama');
      const other = await t.services.nodes.register({
        id: 'n2',
        name: 'n2',
        role: 'member',
        version: '1',
      });
      const refused = await queue.lease({ nodeId: 'n2', unavailable: {} });
      assert.equal(refused, null, 'n2 has no model to run it with');
      const hold = await queue.jobHold(job.id, [other]);
      assert.equal(hold, 'no online node has a model for Ollama (local)');
      const down = { ollama: 'is unavailable' };
      const stopped = await queue.lease({ nodeId: 'n1', unavailable: down });
      assert.equal(stopped, null);
      const both = await queue.jobHold(job.id, [{ ...other, id: 'n1' }, other]);
      assert.equal(both, 'Ollama (local) is unavailable', 'n1 has a model');
      const leased = await queue.lease({ nodeId: 'n1' });
      assert.equal(leased?.title, 'node model');
      assert.equal(leased?.model, 'qwen:8b');
    });

    it('skips a provider at its per-node limit and leases the next job', async () => {
      await enqueue('local one', {
        provider: 'ollama',
        model: 'qwen:8b',
        priority: 9,
      });
      await enqueue('local two', {
        provider: 'ollama',
        model: 'qwen:8b',
        priority: 8,
      });
      await enqueue('hosted', { provider: 'codex' });
      const limits = { ollama: 1 };
      const first = await t.services.queue.lease({
        nodeId: 'n1',
        providerLimits: limits,
      });
      assert.equal(first?.title, 'local one');
      const second = await t.services.queue.lease({
        nodeId: 'n1',
        providerLimits: limits,
      });
      assert.equal(second?.title, 'hosted');
      const other = await t.services.queue.lease({
        nodeId: 'n2',
        providerLimits: limits,
      });
      assert.equal(other?.title, 'local two');
    });

    it('never leases a provider whose per-node limit is 0', async () => {
      await enqueue('mlx job', {
        provider: 'mlx',
        model: 'mlx-community/Qwen',
        priority: 9,
      });
      await enqueue('hosted', { provider: 'codex' });
      const linux = await t.services.queue.lease({
        nodeId: 'n1',
        providerLimits: { mlx: 0 },
      });
      assert.equal(linux?.title, 'hosted');
      const none = await t.services.queue.lease({
        nodeId: 'n1',
        providerLimits: { mlx: 0 },
      });
      assert.equal(none, null);
      const mac = await t.services.queue.lease({
        nodeId: 'mac',
        providerLimits: { mlx: 1 },
      });
      assert.equal(mac?.title, 'mlx job');
    });

    it('keeps a Mac-pinned Ollama job leaseable when a client switches to Claude', async () => {
      const { nodes, queue } = t.services;
      await nodes.register({
        id: 'mac',
        name: 'mac',
        role: 'member',
        version: '0',
        platform: 'darwin',
        capabilities: ['agents'],
      });
      const job = await enqueue('pinned', {
        nodeAffinity: 'mac',
        provider: 'ollama',
        model: 'qwen:8b',
      });
      await assert.rejects(
        queue.setModel(
          job.id,
          { provider: 'claude', model: null, effort: null },
          by
        ),
        { code: 'E_INVALID' }
      );
      const linux = await queue.lease({ nodeId: 'linux' });
      assert.equal(linux, null);
      const local = await queue.lease({ nodeId: 'mac' });
      assert.equal(local?.id, job.id);
      assert.equal(local?.provider, 'ollama');
    });

    it('rejects a default job pinned to a file-only node', async () => {
      const { nodes, queue } = t.services;
      for (const capability of /** @type {const} */ (['files', 'agents'])) {
        await nodes.register({
          id: capability,
          name: capability,
          role: 'member',
          version: '0',
          platform: 'linux',
          capabilities: [capability],
        });
      }
      await assert.rejects(enqueue('stuck', { nodeAffinity: 'files' }), {
        code: 'E_INVALID',
      });
      await expectOrder([]);
      const job = await enqueue('runnable', { nodeAffinity: 'agents' });
      const files = await queue.lease({ nodeId: 'files' });
      assert.equal(files, null);
      const leased = await queue.lease({ nodeId: 'agents' });
      assert.equal(leased?.id, job.id);
    });

    for (const source of ['project', 'job', 'GPU']) {
      it(`checks ${source} labels before pinning a job`, async () => {
        const { projects, nodes, queue } = t.services;
        for (const id of ['plain', 'accelerated']) {
          await nodes.register({
            id,
            name: id,
            role: 'member',
            version: '0',
            platform: 'linux',
            capabilities: ['agents'],
            labels: id === 'plain' ? [] : ['gpu'],
          });
        }
        if (source === 'project') {
          await projects.update(project.id, { labels: ['gpu'] });
        }
        const options = {
          labels: source === 'job' ? ['gpu'] : [],
          gpu: source === 'GPU',
        };
        await assert.rejects(
          enqueue('stuck', { ...options, nodeAffinity: 'plain' }),
          { code: 'E_INVALID', message: /gpu/ }
        );
        await expectOrder([]);
        const job = await enqueue('train', {
          ...options,
          nodeAffinity: 'accelerated',
        });
        const plain = await queue.lease({ nodeId: 'plain', labels: [] });
        assert.equal(plain, null);
        const leased = await queue.lease({
          nodeId: 'accelerated',
          labels: ['gpu'],
          gpuCapacity: 1,
        });
        assert.equal(leased?.id, job.id);
      });
    }

    it('rejects an MLX job pinned to Linux at enqueue', async () => {
      await t.services.nodes.register({
        id: 'linux',
        name: 'linux',
        role: 'member',
        version: '0',
        platform: 'linux',
      });
      await assert.rejects(
        enqueue('pinned', { nodeAffinity: 'linux', provider: 'mlx' }),
        { code: 'E_INVALID' }
      );
      await expectOrder([]);
    });

    it('leases a Mac local-model jobs only, whatever limits it sends', async () => {
      await enqueue('claude job', { provider: 'claude', priority: 9 });
      await enqueue('ollama job', { provider: 'ollama', model: 'qwen:8b' });
      await t.services.nodes.register({
        id: 'mac',
        name: 'mac',
        role: 'member',
        version: '0',
        platform: 'darwin',
        capabilities: ['agents'],
      });
      const local = await t.services.queue.lease({ nodeId: 'mac' });
      assert.equal(local?.title, 'ollama job');
      const none = await t.services.queue.lease({
        nodeId: 'mac',
        providerLimits: { claude: 5 },
      });
      assert.equal(none, null, 'a Mac never takes a claude job');
      const linux = await t.services.queue.lease({ nodeId: 'n1' });
      assert.equal(linux?.title, 'claude job');
    });

    /** @param {string} id - Source job
     * @param {boolean} [sameCommit] - Pin the base
     */
    const repeatJob = (id, sameCommit = false) =>
      runAgain(t.services, id, { actor: by, sameCommit }, async input => {
        const job = await t.services.queue.enqueue(input, by);
        return { job, approvalRef: null };
      });

    describe('run again', () => {
      it('resumes waiting jobs in place and rejects active jobs', async () => {
        const { queue } = t.services;
        const { id } = await enqueue('first');
        await enqueue('last');
        await assert.rejects(repeatJob(id), { code: 'E_CONFLICT' });
        await queue.park(id, by);
        const parked = await repeatJob(id);
        assert.equal(parked.mode, 'resumed');
        await queue.cancel(id, by);
        const cancelled = await repeatJob(id);
        assert.equal(cancelled.mode, 'resumed');
        await expectOrder(['first', 'last']);
        const lease = await queue.lease({ nodeId: 'n1' });
        await assert.rejects(repeatJob(id), { code: 'E_CONFLICT' });
        await queue.markRunning(id, String(lease?.leaseToken), {});
        await assert.rejects(repeatJob(id), { code: 'E_CONFLICT' });
      });

      for (const state of ['failed', 'cancelled']) {
        for (const maxAttempts of [1, 2]) {
          it(`runs a ${state} job again with a budget of ${maxAttempts}`, async () => {
            const { queue } = t.services;
            const { id } = await enqueue('first', { maxAttempts });
            await enqueue('last');
            const lease = await queue.lease({ nodeId: 'n1' });
            const failed = await queue.fail(id, String(lease?.leaseToken), {
              error: 'failed',
              retryable: state === 'cancelled',
            });
            if (state === 'cancelled') {
              if (failed.state === 'queued') {
                t.clock.advance(30_000);
                const next = await queue.lease({ nodeId: 'n1' });
                assert.equal(next?.id, id);
              }
              await queue.cancel(id, by);
            }
            const { mode, job } = await repeatJob(id);
            assert.equal(mode, maxAttempts === 1 ? 'new' : 'retried');
            assert.equal(job.id === id, maxAttempts === 2);
            assert.equal(job.attempts, maxAttempts === 1 ? 0 : 1);
            await expectOrder(['last', 'first']);
          });
        }
      }

      it('moves a successful branch base to the default or pins its recorded commit', async () => {
        const { queue } = t.services;
        const { id } = await enqueue('done', { baseRef: 'topic' });
        const lease = await queue.lease({ nodeId: 'n1' });
        const baseCommit = 'a'.repeat(40);
        await queue.complete(id, String(lease?.leaseToken), {
          metadata: { baseCommit },
        });
        const moved = await repeatJob(id);
        assert.equal(moved.mode, 'new');
        assert.equal(moved.job.metadata.rerunOf, id);
        assert.equal(moved.job.baseRef, project.defaultBranch);
        const pinned = await repeatJob(id, true);
        assert.equal(pinned.job.baseRef, baseCommit);
      });
    });

    it('reruns a finished job as a new job with the same options', async () => {
      const original = await enqueue('again', {
        priority: 7,
        mode: 'ro',
        labels: ['gpu'],
        branch: 'feature/x',
        metadata: { origin: 'chat' },
      });
      await assert.rejects(t.services.queue.rerun(original.id, by), {
        code: 'E_CONFLICT',
      });
      const leased = await t.services.queue.lease({
        nodeId: 'n1',
        labels: ['gpu'],
      });
      await t.services.queue.complete(original.id, String(leased?.leaseToken), {
        resultSummary: 'done',
      });
      const copy = await t.services.queue.rerun(original.id, { by: 'human' });
      assert.notEqual(copy.id, original.id);
      assert.equal(copy.state, 'queued');
      assert.equal(copy.createdBy, 'human');
      assert.deepEqual(copy.metadata, { rerunOf: original.id });
      for (const key of /** @type {const} */ ([
        'projectId',
        'title',
        'prompt',
        'kind',
        'provider',
        'model',
        'mode',
        'baseRef',
        'branch',
        'labels',
        'priority',
        'maxAttempts',
      ])) {
        assert.deepEqual(copy[key], original[key], key);
      }
      const kept = await t.services.jobs.get(original.id);
      assert.equal(kept.state, 'succeeded');
      assert.equal(kept.resultSummary, 'done');
      assert.equal(t.eventsOf('job.queued').at(-1)?.data.jobId, copy.id);
      await assert.rejects(t.services.queue.rerun('j_missing', by), {
        code: 'E_NOT_FOUND',
      });
    });

    it('reruns without the branch the executor named or a deleted parent', async () => {
      const parent = await enqueue('parent');
      const child = await enqueue('child', {
        mode: 'rw',
        kind: 'agent',
        parentId: parent.id,
      });
      await t.services.queue.cancel(parent.id, by);
      const leased = await t.services.queue.lease({ nodeId: 'n1' });
      assert.equal(leased?.id, child.id);
      const token = String(leased?.leaseToken);
      await t.services.queue.markRunning(child.id, token, {
        branch: `vespiary/${child.id}`,
      });
      await t.services.queue.complete(child.id, token, {});
      await t.services.jobs.remove({ ids: [parent.id] }, by);

      const copy = await t.services.queue.rerun(child.id, by);
      assert.equal(copy.branch, null);
      assert.equal(copy.parentId, null);
      assert.equal(copy.mode, 'rw');
      assert.equal(copy.kind, 'agent');

      const fallback = await enqueue('fallback', { mode: 'rw' });
      const second = await t.services.queue.lease({ nodeId: 'n1' });
      assert.equal(second?.id, copy.id);
      await t.services.queue.cancel(copy.id, by);
      const third = await t.services.queue.lease({ nodeId: 'n1' });
      assert.equal(third?.id, fallback.id);
      const thirdToken = String(third?.leaseToken);
      await t.services.queue.markRunning(fallback.id, thirdToken, {
        branch: `vespiary-${fallback.id}`,
      });
      await t.services.queue.complete(fallback.id, thirdToken, {});
      const again = await t.services.queue.rerun(fallback.id, by);
      assert.equal(again.branch, null);
    });

    it('leases the first eligible job and honours labels, affinity, capacity and draining', async () => {
      await enqueue('gpu', { labels: ['gpu'], priority: 9 });
      await enqueue('pinned', { nodeAffinity: 'n2', priority: 8 });
      await enqueue('plain');
      const first = await t.services.queue.lease({ nodeId: 'n1', labels: [] });
      assert.equal(first?.title, 'plain');
      assert.equal(first?.state, 'leased');
      assert.equal(first?.leaseNode, 'n1');
      assert.equal(typeof first?.leaseToken, 'string');
      assert.equal(first?.leaseExpiresAt, t.clock.now() + 60_000);
      const none = await t.services.queue.lease({ nodeId: 'n1', labels: [] });
      assert.equal(none, null);
      const gpu = await t.services.queue.lease({
        nodeId: 'n1',
        labels: ['gpu'],
      });
      assert.equal(gpu?.title, 'gpu');
      const full = await t.services.queue.lease({ nodeId: 'n2', capacity: 0 });
      assert.equal(full, null);
      await t.services.nodes.register({
        id: 'n2',
        name: 'two',
        role: 'member',
        version: '0',
      });
      await t.services.nodes.setDraining('n2', true, by);
      const draining = await t.services.queue.lease({ nodeId: 'n2' });
      assert.equal(draining, null);
      await t.services.nodes.setDraining('n2', false, by);
      const pinned = await t.services.queue.lease({
        nodeId: 'n2',
        capacity: 1,
      });
      assert.equal(pinned?.title, 'pinned');
      const [leasedEvent] = t.eventsOf('job.leased');
      assert.equal(leasedEvent?.data.nodeId, 'n1');
      assert.equal(leasedEvent?.data.attempt, 1);
      assert.ok(Number(leasedEvent?.data.maxAttempts) > 0);
    });

    it('labels a GPU job and its project labels, and runs one GPU job at a time on a node', async () => {
      const gpuJob = await enqueue('train', { gpu: true, labels: ['big'] });
      assert.deepEqual(gpuJob.labels.toSorted(), ['big', 'gpu']);
      await enqueue('tune', { labels: ['gpu'] });
      await enqueue('lint');
      await t.services.projects.update(project.id, { labels: ['linux'] });
      const fromProject = await enqueue('build');
      assert.deepEqual(fromProject.labels, ['linux']);

      const node = { nodeId: 'n_gpu', labels: ['gpu', 'big', 'linux'] };
      const first = await t.services.queue.lease({ ...node, gpuCapacity: 1 });
      assert.equal(first?.title, 'train');
      const second = await t.services.queue.lease({ ...node, gpuCapacity: 1 });
      assert.equal(second?.title, 'lint', 'the GPU job waits for the GPU');
      const third = await t.services.queue.lease({ ...node, gpuCapacity: 2 });
      assert.equal(third?.title, 'tune', 'a second GPU slot takes it');
      const other = await t.services.queue.lease({
        nodeId: 'n_other',
        labels: ['gpu'],
        gpuCapacity: 1,
      });
      assert.equal(other, null, "the project's label keeps build off it");
      const build = await t.services.queue.lease({ ...node, gpuCapacity: 0 });
      assert.equal(build?.title, 'build');
    });

    it("keeps concurrent leases within the node's capacity and repeats a request's lease", async () => {
      for (let i = 0; i < 8; i++) {
        await enqueue(`job-${i}`);
      }
      const racing = Array.from({ length: 8 }, () =>
        t.services.queue.lease({ nodeId: 'n_race', capacity: 2 })
      );
      const leased = await Promise.all(racing);
      assert.equal(leased.filter(Boolean).length, 2);

      const retries = Array.from({ length: 4 }, () =>
        t.services.queue.lease({
          nodeId: 'n_retry',
          capacity: 5,
          requestId: 'req-1',
        })
      );
      const repeated = await Promise.all(retries);
      const ids = new Set(repeated.map(job => job?.id));
      assert.equal(ids.size, 1, 'every retry of one request gets the same job');
      const fresh = await t.services.queue.lease({
        nodeId: 'n_retry',
        capacity: 5,
        requestId: 'req-2',
      });
      assert.ok(fresh && !ids.has(fresh.id));
    });

    it('finds an eligible job behind any number of jobs this node cannot take', async () => {
      const other = await createProject(t.services, 'other');
      for (let i = 0; i < 60; i++) {
        await enqueue(`gpu-${i}`, { labels: ['gpu'], priority: 5 });
      }
      for (let i = 0; i < 60; i++) {
        await t.services.queue.enqueue(
          {
            project: other.name,
            title: `other-${i}`,
            prompt: 'p',
            priority: 5,
          },
          by
        );
      }
      await enqueue('cpu');
      const leased = await t.services.queue.lease({
        nodeId: 'n_cpu',
        labels: ['arm'],
        projects: [project.id],
      });
      assert.equal(leased?.title, 'cpu');
    });

    it('never leases one job twice under concurrency', async () => {
      for (let i = 0; i < 5; i++) {
        await enqueue(`job-${i}`);
      }
      const results = await Promise.all(
        Array.from({ length: 12 }, (_, index) =>
          t.services.queue.lease({ nodeId: `n${index % 3}` })
        )
      );
      const ids = results.filter(Boolean).map(job => job?.id);
      assert.equal(ids.length, 5);
      assert.equal(new Set(ids).size, 5);
    });

    it('runs a job to success with heartbeats, fenced by the lease token', async () => {
      await enqueue('a');
      const leased = await t.services.queue.lease({ nodeId: 'n1' });
      assert.ok(leased);
      const token = leased.leaseToken;
      t.clock.advance(30_000);
      const beat = await t.services.queue.heartbeat(leased.id, token);
      assert.equal(beat.leaseExpiresAt, t.clock.now() + 60_000);
      const running = await t.services.queue.markRunning(leased.id, token, {
        pid: 4242,
        branch: 'vespiary/a',
      });
      assert.equal(running.state, 'running');
      assert.equal(running.pid, 4242);
      assert.equal(running.branch, 'vespiary/a');
      assert.equal(running.startedAt, t.clock.now());
      assert.equal(t.eventsOf('job.started')[0]?.data.title, 'a');
      await assert.rejects(
        t.services.queue.complete(leased.id, 'stale-token', {}),
        { code: 'E_CONFLICT' }
      );
      await assert.rejects(
        t.services.queue.heartbeat(leased.id, 'stale-token'),
        { code: 'E_CONFLICT' }
      );
      const done = await t.services.queue.complete(leased.id, token, {
        exitCode: 0,
        resultSummary: 'all good',
      });
      assert.equal(done.state, 'succeeded');
      assert.equal(done.resultSummary, 'all good');
      assert.equal(done.finishedAt, t.clock.now());
      await assert.rejects(t.services.queue.heartbeat(leased.id, token), {
        code: 'E_CONFLICT',
      });
      await assert.rejects(
        t.services.queue.fail(leased.id, token, { error: 'late' }),
        { code: 'E_CONFLICT' }
      );
      assert.deepEqual(
        t.recorded
          .filter(event => event.subjectId === leased.id)
          .map(event => event.type),
        ['job.queued', 'job.leased', 'job.started', 'job.succeeded']
      );
    });

    it("keeps a succeeded job's result in the store for nodes that did not run it", async () => {
      await enqueue('remote');
      const leased = await t.services.queue.lease({ nodeId: 'n_elsewhere' });
      const missing = await t.services.jobs.readResult(String(leased?.id));
      assert.equal(missing, null);
      const report = `# Review\n${'details '.repeat(5_000)}\nVerdict: reject`;
      await t.services.queue.complete(
        String(leased?.id),
        String(leased?.leaseToken),
        {
          resultSummary: report.slice(0, 500),
          resultText: report,
        }
      );
      const stored = await t.services.jobs.readResult(String(leased?.id));
      assert.equal(stored, report);
      const job = await t.services.jobs.get(String(leased?.id));
      assert.equal(job.resultSummary, report.slice(0, 500));
      const preview = await t.services.jobs.reportPreview(job);
      assert.equal(preview, report.slice(0, 501));
    });

    it('keeps a report that fits exactly and ignores whitespace after it', async () => {
      await enqueue('exact');
      const leased = await t.services.queue.lease({ nodeId: 'n1' });
      assert.ok(leased?.leaseToken);
      const resultSummary = `${'All checks passed. '.repeat(26)}Passed`;
      assert.equal(resultSummary.length, 500);
      const job = await t.services.queue.complete(
        leased.id,
        leased.leaseToken,
        {
          resultSummary,
          resultText: `\n${resultSummary}\t\n`,
        }
      );
      const preview = await t.services.jobs.reportPreview(job);
      assert.equal(preview, resultSummary);
    });

    it('requeues retryable failures with backoff and parks them when attempts run out', async () => {
      const job = await enqueue('flaky', { maxAttempts: 2 });
      const first = await t.services.queue.lease({ nodeId: 'n1' });
      assert.equal(first?.id, job.id);
      const requeued = await t.services.queue.fail(
        job.id,
        String(first?.leaseToken),
        { error: 'boom', exitCode: 1 }
      );
      assert.equal(requeued.state, 'queued');
      assert.equal(requeued.attempts, 1);
      assert.equal(requeued.rank, job.rank);
      assert.equal(requeued.availableAt, t.clock.now() + 30_000);
      const tooEarly = await t.services.queue.lease({ nodeId: 'n1' });
      assert.equal(tooEarly, null);
      t.clock.advance(30_000);
      const second = await t.services.queue.lease({ nodeId: 'n1' });
      assert.equal(second?.id, job.id);
      const parked = await t.services.queue.fail(
        job.id,
        String(second?.leaseToken),
        { error: 'boom again' }
      );
      assert.equal(parked.state, 'parked');
      assert.equal(parked.attempts, 2);
      assert.equal(parked.metadata.parkReason, 'attempts');
      assert.equal(parked.error, 'boom again');
      const [parkedEvent] = t.eventsOf('job.parked');
      assert.equal(parkedEvent?.data.reason, 'attempts');
      assert.equal(parkedEvent?.data.title, 'flaky');
      assert.equal(t.eventsOf('job.requeued')[0]?.data.title, 'flaky');
      const resumed = await t.services.queue.resume(job.id, by);
      assert.equal(resumed.attempts, 0);
      assert.equal(resumed.availableAt, null);
    });

    it('requeues a usage-limited failure without using up an attempt, up to a cap', async () => {
      const job = await enqueue('limited', { maxAttempts: 1 });
      for (let round = 0; round < 20; round += 1) {
        const leased = await t.services.queue.lease({ nodeId: 'n1' });
        assert.equal(leased?.id, job.id);
        const requeued = await t.services.queue.fail(
          job.id,
          String(leased?.leaseToken),
          {
            error: "You've hit your weekly limit",
            usageLimited: { availableAt: t.clock.now() },
          }
        );
        assert.equal(requeued.state, 'queued');
        assert.equal(requeued.attempts, 0);
        assert.equal(requeued.availableAt, t.clock.now());
      }

      assert.equal(t.eventsOf('job.requeued')[0]?.data.reason, 'usage_limit');
      // Past the cap it counts, so a job cannot requeue forever.
      const last = await t.services.queue.lease({ nodeId: 'n1' });
      const parked = await t.services.queue.fail(
        job.id,
        String(last?.leaseToken),
        {
          error: "You've hit your weekly limit",
          usageLimited: { availableAt: t.clock.now() },
        }
      );
      assert.equal(parked.state, 'parked');
      assert.equal(parked.attempts, 1);
    });

    it('reserves scheduling history at enqueue', async () => {
      const job = await enqueue('client', {
        metadata: {
          providerCooldowns: { codex: t.clock.now() + 1000 },
          attemptedTargets: { '["codex",null]': null },
          usageLimitUntil: 1000,
          usageLimitRequeues: 20,
          fallback: { reason: 'fake' },
          custom: 'kept',
        },
      });
      assert.deepEqual(job.metadata, { custom: 'kept' });
    });

    for (const withFallback of [false, true]) {
      it(`leases past malformed history with fallbacks ${withFallback ? 'on' : 'off'}`, async () => {
        const { queue, settings } = t.services;
        if (withFallback) {
          await settings.update('swarm', { fallbacks: ['grok:next'] });
        }
        const first = await enqueue('legacy', { model: 'bad' });
        const healthy = await enqueue('healthy');
        const poison = { toString: null };
        await t.store.run('UPDATE jobs SET metadata = ? WHERE id = ?', [
          JSON.stringify({
            providerCooldowns: { codex: poison, grok: [t.clock.now() + 1000] },
            attemptedTargets: {
              '["codex","bad"]': withFallback
                ? poison
                : String(t.clock.now() + 1000),
              '["grok","next"]': poison,
            },
            usageLimitUntil: poison,
            usageLimitRequeues: poison,
          }),
          first.id,
        ]);
        const request = { nodeId: 'n1', unavailable: {} };
        const lease = await queue.lease(request);
        assert.equal(lease?.id, first.id);
        assert.equal(lease?.provider, 'codex');
        const next = await queue.lease(request);
        assert.equal(next?.id, healthy.id);
        const retry = await queue.fail(first.id, String(lease?.leaseToken), {
          error: 'weekly limit',
          usageLimited: { availableAt: t.clock.now() + 60000 },
        });
        assert.equal(retry.metadata.usageLimitRequeues, 1);
        const replacement = await queue.lease(request);
        assert.equal(replacement?.provider, withFallback ? 'grok' : undefined);
      });
    }

    it('remembers every CLI cooldown until reset', async () => {
      const { queue, settings } = t.services;
      await settings.update('swarm', {
        fallbacks: ['grok', 'claude', 'ollama:qwen:8b'],
      });
      const job = await enqueue('cycle');
      for (const provider of ['codex', 'grok', 'claude', 'ollama']) {
        const lease = await queue.lease({ nodeId: 'n1' });
        assert.equal(lease?.provider, provider);
        await queue.fail(job.id, String(lease?.leaseToken), {
          error: 'weekly limit',
          usageLimited: {
            availableAt: t.clock.now() + (provider === 'grok' ? 1000 : 60000),
          },
        });
      }
      const wait = await queue.lease({ nodeId: 'n1' });
      assert.equal(wait, null);
      t.clock.advance(1000);
      const reset = await queue.lease({ nodeId: 'n1' });
      assert.equal(reset?.provider, 'grok');
    });

    it('advances past rejected models and stops at exhaustion', async () => {
      const { queue, settings } = t.services;
      await settings.update('providers', {
        codex: { preferredModels: ['bad', 'other'] },
      });
      await settings.update('swarm', { fallbacks: ['codex:bad', 'grok:last'] });
      const job = await enqueue('reject', { maxAttempts: 5 });
      for (const model of ['bad', 'other', 'last']) {
        const lease = await queue.lease({ nodeId: 'n1' });
        assert.equal(lease?.model, model);
        const result = await queue.fail(job.id, String(lease?.leaseToken), {
          error: `unknown model ${model}`,
        });
        assert.equal(result.state, model === 'last' ? 'failed' : 'queued');
      }
    });

    it('drops only provider delays on a manual switch', async () => {
      const { queue, settings } = t.services;
      await settings.update('swarm', { fallbacks: ['grok'] });
      const job = await enqueue('switch');
      const first = await queue.lease({ nodeId: 'n1' });
      await queue.fail(job.id, String(first?.leaseToken), {
        error: 'weekly limit',
        usageLimited: { availableAt: t.clock.now() + 60000 },
      });
      await queue.setModel(job.id, { provider: 'claude' }, by);
      const next = await queue.lease({ nodeId: 'n1' });
      assert.equal(next?.provider, 'claude');
      assert.equal(next?.metadata.fallback, undefined);
      await queue.fail(job.id, String(next?.leaseToken), {
        error: 'temporary',
      });
      await queue.setModel(job.id, { provider: 'grok' }, by);
      const wait = await queue.lease({ nodeId: 'n1' });
      assert.equal(wait, null);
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

    it('validates model ids consistently across queue and settings', async () => {
      const { queue, settings, projects } = t.services;
      const job = await enqueue('valid', { model: 'vendor/model:tag' });
      for (const model of ['bad\0id', 'x'.repeat(201)]) {
        await assert.rejects(enqueue('invalid', { model }));
        await assert.rejects(
          queue.setModel(job.id, { provider: 'codex', model }, by)
        );
        await assert.rejects(
          settings.update('swarm', { fallbacks: [`ollama:${model}`] })
        );
        await assert.rejects(
          settings.update('providers', { codex: { preferredModels: [model] } })
        );
        await assert.rejects(
          projects.update(project.id, {
            providerOverrides: { codex: { model } },
          })
        );
      }
    });

    it('preserves a null model across a preference change on rerun', async () => {
      const { queue, settings } = t.services;
      const job = await enqueue('default');
      const lease = await queue.lease({ nodeId: 'n1' });
      await queue.complete(job.id, String(lease?.leaseToken), {});
      await settings.update('providers', {
        codex: { preferredModels: ['new'] },
      });
      const copy = await queue.rerun(job.id, by);
      assert.equal(copy.model, null);
      const fresh = await enqueue('fresh');
      assert.equal(fresh.model, 'new');
    });

    it('snapshots preferences below explicit and project models and locks changes at lease', async () => {
      const { settings, projects, queue } = t.services;
      await settings.update('providers', {
        codex: { preferredModels: ['first', 'second'] },
      });
      const preferred = await enqueue('preferred');
      assert.equal(preferred.model, 'first');
      await projects.update(project.id, {
        providerOverrides: { codex: { model: 'project' } },
      });
      const scoped = await enqueue('project');
      assert.equal(scoped.model, 'project');
      const explicit = await enqueue('explicit', { model: 'custom' });
      assert.equal(explicit.model, 'custom');
      const changed = await queue.setModel(
        preferred.id,
        { provider: 'codex' },
        by
      );
      assert.equal(changed.model, 'project');
      await queue.lease({ nodeId: 'n1' });
      await assert.rejects(
        queue.setModel(preferred.id, { provider: 'grok' }, by),
        /queued/
      );
    });
    it('skips unavailable accounts and preserves pins, capacity and model tags', async () => {
      const { settings, accounts, queue } = t.services;
      await assert.rejects(
        settings.update('swarm', { fallbacks: ['unknown:x'] })
      );
      await settings.update('swarm', {
        fallbacks: ['codex', 'grok', 'ollama:qwen3:8b'],
      });
      const account = await reviewedAccount(t.services, {
        provider: 'codex',
        label: 'primary',
        authKind: 'cli_login',
      });
      await accounts.setCooldown(account.id, {
        until: t.clock.now() + 3600000,
        error: 'weekly usage limit',
      });
      await enqueue('pinned', { accountId: account.id });
      const job = await enqueue('free');
      const holds = await queue.holds([]);
      assert.deepEqual(holds, {
        total: 1,
        reasons: { 'usage limit': 1 },
        until: t.clock.now() + 3600000,
      });
      const request = { nodeId: 'n1', signedOut: ['grok'] };
      const held = await queue.lease({
        ...request,
        providerLimits: { ollama: 0 },
      });
      assert.equal(held, null);
      const leased = await queue.lease(request);
      assert.equal(leased?.id, job.id);
      assert.equal(leased?.provider, 'ollama');
      assert.equal(leased?.model, 'qwen3:8b');
      assert.match(JSON.stringify(leased?.metadata), /weekly limit/);
    });
    it('uses the next provider default on a CLI usage limit without skipping retry backoff', async () => {
      const { settings, queue } = t.services;
      await settings.update('swarm', { fallbacks: ['grok'] });
      await settings.update('providers', {
        grok: { preferredModels: ['grok-4'] },
      });
      const job = await enqueue('cli');
      const first = await queue.lease({ nodeId: 'n1' });
      await queue.fail(job.id, String(first?.leaseToken), {
        error: 'weekly limit',
        usageLimited: { availableAt: t.clock.now() + 60000 },
      });
      const second = await queue.lease({ nodeId: 'n1' });
      assert.equal(second?.provider, 'grok');
      assert.equal(second?.model, 'grok-4');
      await queue.fail(job.id, String(second?.leaseToken), {
        error: 'retry',
        retryable: true,
      });
      const wait = await queue.lease({ nodeId: 'n1' });
      assert.equal(wait, null);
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

    it('retains the role pin on resume and accepts an explicit rerun override', async () => {
      const { queue, settings } = t.services;
      await settings.update('swarm', {
        review: { account: 'review-team', accountFailover: true },
      });
      const review = await enqueue('inspect', { kind: 'review' });
      assert.equal(review.accountId, 'review-team');
      await queue.park(review.id, by);
      const resumed = await queue.resume(review.id, by);
      assert.equal(resumed.metadata.accountFailover, true);
      await queue.cancel(review.id, by);
      const input = await queue.rerunInput(review.id, { accountId: null });
      assert.equal(input.accountId, null);
      const retried = await queue.retry(review.id, by, {
        accountId: 'replacement',
      });
      assert.equal(retried.accountId, 'replacement');
      assert.equal(retried.metadata.accountFailover, false);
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

    /** @param {string} id @param {'member'|'satellite'} role */
    const join = (id, role) =>
      t.services.nodes.register({ id, name: id, role, version: '1' });

    describe('jobs every live node refuses', () => {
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
        const auto = await enqueue('auto', { nodeAffinity: 'elsewhere' });
        const reason = 'no node has a usable account for this pin';
        /** @param {readonly string[] | undefined} terms @param {Record<string,string>} [unavailable] */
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
        const other = await queue.jobHold(auto.id, [satellite]);
        assert.equal(other, null, 'no live node matches it');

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

    it('settles jobs whose agent output carries NUL characters', async () => {
      await enqueue('nul-fail');
      await enqueue('nul-done');
      const failing = await t.services.queue.lease({ nodeId: 'n1' });
      const failed = await t.services.queue.fail(
        String(failing?.id),
        String(failing?.leaseToken),
        {
          error: 'crash\u0000junk',
          retryable: false,
        }
      );
      assert.equal(failed.state, 'failed');
      assert.equal(failed.error?.replaceAll('\u0000', ''), 'crashjunk');
      const passing = await t.services.queue.lease({ nodeId: 'n1' });
      await t.services.jobs.progress(String(passing?.id), 'half\u0000way', {
        by: 'agent',
      });
      const done = await t.services.queue.complete(
        String(passing?.id),
        String(passing?.leaseToken),
        {
          resultSummary: 'done\u0000',
          metadata: { note: 'a\u0000b' },
        }
      );
      assert.equal(done.state, 'succeeded');
      assert.equal(done.resultSummary?.replaceAll('\u0000', ''), 'done');
      assert.equal(done.metadata.note, 'ab');
    });

    it('fails non-retryable errors terminally', async () => {
      await enqueue('broken');
      const leased = await t.services.queue.lease({ nodeId: 'n1' });
      const failed = await t.services.queue.fail(
        String(leased?.id),
        String(leased?.leaseToken),
        {
          error: 'bad prompt',
          retryable: false,
        }
      );
      assert.equal(failed.state, 'failed');
      assert.equal(t.eventsOf('job.failed').length, 1);
      const retried = await t.services.queue.retry(failed.id, by);
      assert.equal(retried.state, 'queued');
      assert.equal(retried.error, null);
    });

    it('reclaims expired leases after a simulated node crash, without double ownership', async () => {
      const job = await enqueue('a', { maxAttempts: 2 });
      const crashed = await t.services.queue.lease({ nodeId: 'n-crashed' });
      assert.ok(crashed);
      await t.services.queue.markRunning(job.id, crashed.leaseToken, {
        pid: 1,
      });
      t.clock.advance(59_000);
      const early = await t.services.queue.reclaimExpired();
      assert.deepEqual(early, { requeued: [], parked: [] });
      t.clock.advance(2_000);
      const reclaimed = await t.services.queue.reclaimExpired();
      assert.deepEqual(reclaimed, { requeued: [job.id], parked: [] });
      const again = await t.services.queue.reclaimExpired();
      assert.deepEqual(again, { requeued: [], parked: [] });
      const requeued = await t.services.jobs.get(job.id);
      assert.equal(requeued.state, 'queued');
      assert.equal(requeued.attempts, 0);
      assert.equal(requeued.leaseNode, null);
      assert.equal(requeued.pid, null);
      assert.equal(requeued.error, 'A node lost its connection');

      t.clock.advance(30_000);
      const takeover = await t.services.queue.lease({ nodeId: 'n-healthy' });
      assert.equal(takeover?.id, job.id);
      // The crashed node comes back and tries to report: every write is
      // refused.
      await assert.rejects(
        t.services.queue.heartbeat(job.id, crashed.leaseToken),
        { code: 'E_CONFLICT' }
      );
      await assert.rejects(
        t.services.queue.complete(job.id, crashed.leaseToken, {}),
        { code: 'E_CONFLICT' }
      );
      await assert.rejects(
        t.services.queue.markRunning(job.id, crashed.leaseToken, {}),
        { code: 'E_CONFLICT' }
      );
      const owned = await t.services.jobs.get(job.id);
      assert.equal(owned.leaseNode, 'n-healthy');

      t.clock.advance(61_000);
      const second = await t.services.queue.reclaimExpired();
      assert.deepEqual(second, { requeued: [job.id], parked: [] });
      assert.equal(t.eventsOf('job.requeued').length, 2);
    });

    it('lists leased jobs with tokens for reattach on the owning node only', async () => {
      await enqueue('a');
      await enqueue('b');
      const leased = await t.services.queue.lease({ nodeId: 'n1' });
      await t.services.queue.lease({ nodeId: 'n2' });
      const mine = await t.services.queue.leasedBy('n1');
      assert.deepEqual(
        mine.map(job => [job.id, job.leaseToken]),
        [[leased?.id, leased?.leaseToken]]
      );
    });

    it('cancels running jobs and tells the owning node through the event', async () => {
      await enqueue('a');
      const leased = await t.services.queue.lease({ nodeId: 'n1' });
      assert.ok(leased);
      await t.services.queue.markRunning(leased.id, leased.leaseToken, {
        pid: 99,
      });
      const cancelled = await t.services.queue.cancel(leased.id, {
        by: 'admin',
        reason: 'not needed',
      });
      assert.equal(cancelled.state, 'cancelled');
      assert.equal(cancelled.error, 'not needed');
      const [event] = t.eventsOf('job.cancelled');
      assert.deepEqual(
        {
          nodeId: event?.data.nodeId,
          previousState: event?.data.previousState,
          pid: event?.data.pid,
        },
        { nodeId: 'n1', previousState: 'running', pid: 99 }
      );
      await assert.rejects(
        t.services.queue.complete(leased.id, leased.leaseToken, {}),
        { code: 'E_CONFLICT' }
      );
      await assert.rejects(t.services.queue.cancel(leased.id, by), {
        code: 'E_CONFLICT',
      });
    });

    it('scrubs failed jobs before persistence and event delivery', async () => {
      const job = await enqueue('failure');
      const lease = await t.services.queue.lease({ nodeId: 'n1' });
      await t.services.queue.fail(job.id, String(lease?.leaseToken), {
        error: 'Bearer opaqueAgentFailure',
        retryable: false,
      });
      const stored = await t.store.get('SELECT error FROM jobs WHERE id = ?', [
        job.id,
      ]);
      const failed = t.eventsOf('job.failed');
      assert.equal(failed.length, 1);
      assert.doesNotMatch(
        JSON.stringify([stored, failed]),
        /opaqueAgentFailure/
      );
    });

    it('emits events only after commit', async () => {
      const events = [];
      t.events.on('job.queued', event => {
        events.push(event);
      });
      await assert.rejects(enqueue('x', { parentId: 'j_missing' }));
      assert.equal(events.length, 0);
      const rows = await t.services.eventsLog.list({ types: ['job.queued'] });
      assert.equal(rows.length, 0);
      await enqueue('y');
      assert.equal(events.length, 1);
    });
  });
}
