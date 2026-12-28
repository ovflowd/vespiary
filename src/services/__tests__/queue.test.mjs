import assert from 'node:assert/strict';
import { it } from 'node:test';

import { by, queueSuite } from './queue-fixture.mjs';

/** @import { createTestServices } from '#test/services.mjs' */
/** @import { Project } from '../types.d.ts' */
/** @import { JobFailure } from '../queue/types.d.ts' */

it('types a job failure kind', () => {
  // @ts-expect-error An unresolved FailureKind would allow any value.
  const kind = /** @satisfies {JobFailure['kind']} */ ('unknown');
  assert.equal(kind, 'unknown');
});

/** @type {Awaited<ReturnType<typeof createTestServices>>} */
let t;
/** @type {Project} */
let project;

queueSuite(
  (enqueue, expectOrder, driver) => {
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

    it('defaults review priority above ordinary jobs and respects explicit priorities', async () => {
      const ordinary = await enqueue('ordinary');
      const review = await enqueue('review', { kind: 'review' });
      assert.equal(ordinary.priority, 0);
      assert.equal(review.priority, 1);
      const leased = await t.services.queue.lease({ nodeId: 'n1' });
      assert.equal(leased?.id, review.id);
      for (const priority of [0, -2, 8]) {
        const chosen = await enqueue('chosen', { kind: 'review', priority });
        assert.equal(chosen.priority, priority);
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
    it('accepts only literal branch names and nonempty trailing-star prefixes', async () => {
      const id = project.id;
      const update = (/** @type {string|string[]|null} */ jobBranchPatterns) =>
        t.services.projects.update(id, {
          providerOverrides: { jobBranchPatterns },
        });
      for (const value of [
        null,
        'feat/*',
        ['*'],
        ['feat/*-*'],
        ['feat/../x'],
        ['refs/heads/*'],
        ['origin/x'],
        ['a//b'],
        ['feat/.x'],
        ['x.lock'],
        ['feat/'],
        ['-x'],
        ['x'.repeat(201)],
      ]) {
        await assert.rejects(update(value), { code: 'E_INVALID' });
      }
      const allowed = ['feat/ui-*', 'fix/*', 'docs/guide'];
      const updated = await update(allowed);
      assert.deepEqual(updated.providerOverrides.jobBranchPatterns, allowed);
    });

    it('queues an allowed custom name where jobs push', async () => {
      await t.services.projects.update(project.id, {
        defaultBranch: 'main',
        pushBranches: true,
        providerOverrides: { jobBranchPatterns: ['feat/*'] },
      });
      const job = await enqueue('named', { branch: 'feat/ui' });
      assert.equal(job.branch, 'feat/ui');
      await assert.rejects(
        enqueue('other', { branch: 'fix/ui' }),
        /non-job branch/
      );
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
  },
  (services, testProject) => {
    t = services;
    project = testProject;
  }
);
