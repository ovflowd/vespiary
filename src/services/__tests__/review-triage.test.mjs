import assert from 'node:assert/strict';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { it } from 'node:test';

import { providerId } from '#config/fields.mjs';
import { reviewPaths } from '#executor/worktree.mjs';
import { digest } from '#git/queue/policy.mjs';
import { createSourceRepo, git } from '#test/executor.mjs';
import {
  approved as approvalReport,
  block,
  by,
  finding,
  finish,
  head,
  inspected,
  paths,
  report,
  setup,
} from '#test/review.mjs';
import { createTestServices } from '#test/services.mjs';
import { reviewedAccount, unavailableExcept } from '#test/terms.mjs';

import { shipAnswer, startTieBreak, startTriage } from './review-fixture.mjs';

it('opens an owner decision after triage and files blockers only when accepted', async () => {
  await using t = await createTestServices();
  const { reviews, queue, approvals, jobs, followups, settings, projects } =
    t.services;
  const project = await projects.create({
    name: 'demo',
    sourceKind: 'git',
    source: 'https://example.org/repo',
    defaultBranch: 'main',
    pushBranches: true,
    providerOverrides: {
      mergeQueue: { enabled: true },
      review: { convergence: 'converge', softLimit: 1 },
    },
  });
  const root = await queue.enqueue(
    { project: project.id, title: 'work', prompt: 'edit' },
    by
  );
  await finish(t, 'done', {
    commit: head,
    pushed: true,
    mergeSource: digest(project.source),
  });
  await settings.update('swarm', { fallbacks: ['claude'] });
  const reviewed = { baseCommit: head, mergeSource: digest(project.source) };
  const item = finding();
  await reviews.tick();
  await finish(t, report(head, [item]), reviewed);
  await reviews.tick();
  const [triage] = await queue.list();
  assert.equal(triage.createdBy, 'review-triage');
  assert.match(triage.prompt, /inspected/);
  assert.match(triage.prompt, new RegExp(item.id));
  await finish(
    t,
    block('vespiary-triage', {
      version: 1,
      inspected,
      head,
      status: 'complete',
      answers: [
        {
          id: item.id,
          severity: 'low',
          reachable: 'multi-actor race',
          ship: true,
          justification: 'Requires two actors.',
        },
      ],
    }),
    reviewed
  );
  await reviews.tick();
  const waiting = await jobs.get(root.id);
  assert.equal(waiting.autopilot?.status, 'needs owner');
  const approval = await approvals.get(String(waiting.autopilot?.approvalId));
  assert.deepEqual(approval.detail.choices, [
    'land',
    'another',
    'three',
    'sweep',
    'cancel',
  ]);
  const scope = { projects: [root.projectId] };
  const before = await followups.list(scope, { limit: 1 });
  assert.equal(before.items.length, 0);
  await approvals.decide(approval.id, {
    by: 'owner',
    roles: ['owner'],
    via: 'test',
    approve: true,
    reviewChoice: 'land',
  });
  await reviews.tick();
  const approved = await jobs.get(root.id);
  assert.equal(approved.autopilot?.approvedSha, head);
  const after = await followups.list(scope, { limit: 1 });
  assert.equal(after.items[0].rule, 'triaged-release');
});

it('keeps the round and the owner request when a triage job runs again', async () => {
  await using t = await createTestServices();
  const { reviews, queue, approvals, jobs } = t.services;
  const { root, original } = await startTriage(t);
  const [triage] = await queue.list({ state: 'queued' });
  assert.equal(triage.createdBy, 'review-triage');
  const pilot = async () => {
    const job = await jobs.get(root.id);
    assert.ok(job.autopilot);
    return job.autopilot;
  };

  await queue.park(triage.id, by);
  await queue.resume(triage.id, by);
  await reviews.tick();
  const resumed = await pilot();
  assert.equal(resumed.status, 'triage');
  assert.equal(resumed.triageId, triage.id);
  assert.equal(resumed.reviewId, original.id);

  await queue.cancel(triage.id, by);
  await reviews.tick();
  const waiting = await pilot();
  assert.equal(waiting.status, 'needs owner');
  await assert.rejects(queue.rerun(triage.id, by), {
    code: 'E_CONFLICT',
    message: /review loop starts triage itself/,
  });
  await queue.resume(triage.id, by);
  await reviews.tick();
  const after = await pilot();
  assert.equal(after.status, 'needs owner');
  assert.deepEqual(
    after.history?.map(round => round.reviewId),
    [original.id]
  );
  const approval = await approvals.get(String(waiting.approvalId));
  assert.equal(approval.state, 'pending');
});

it('withholds approval when triage or a tie-break lacks an independent reviewer', async t => {
  for (const stage of ['triage', 'tie-break']) {
    for (const fallback of [false, true]) {
      const label = fallback
        ? 'original execution target'
        : 'no available target';
      await t.test(`${stage}: ${label}`, async () => {
        await using db = await createTestServices();
        const { queue, reviews, jobs } = db.services;
        const item = finding();
        const triage = stage === 'triage';
        const start = triage
          ? () => startTriage(db, {}, fallback)
          : () => startTieBreak(db, fallback);
        const { root, original } = await start();
        const [child] = await queue.list({ state: 'queued' });
        if (fallback) {
          assert.notEqual(child.provider, original.provider);
          await queue.setModel(
            child.id,
            { provider: providerId.parse(original.provider) },
            by
          );
          const answer = triage
            ? block('vespiary-triage', {
                version: 1,
                inspected,
                head,
                status: 'complete',
                answers: [shipAnswer(item)],
              })
            : `B1 dismissed: checked the caller\n${approvalReport}`;
          await finish(db, answer, {
            baseCommit: head,
            model: original.metadata.model,
          });
          await reviews.tick();
        } else {
          assert.equal(child, undefined);
        }
        const saved = await jobs.get(root.id);
        const pilot = saved.autopilot;
        const expected = fallback ? stage : 'needs owner';
        assert.equal(pilot?.status, expected);
        if (expected === 'needs owner') {
          assert.match(pilot?.reason ?? '', /independent/i);
        }
        assert.equal(pilot?.approvedSha, undefined);
      });
    }
  }
});

for (const stage of ['triage', 'tie-break']) {
  it(`resumes after the only independent reviewer signs back in (${stage})`, async () => {
    await using t = await createTestServices();
    const { queue, nodes, jobs, reviews } = t.services;
    const worker = await nodes.register({
      id: 'node',
      name: 'worker',
      role: 'member',
      version: '1',
    });
    const offer = {
      nodeId: worker.id,
      unavailable: { ...unavailableExcept('codex'), claude: 'is signed out' },
    };
    await queue.lease(offer);
    const started =
      stage === 'triage' ? startTriage(t) : startTieBreak(t, true);
    const { root } = await started;
    const [child] = await queue.list({ state: 'queued' });
    assert.equal(child?.provider, 'claude');
    const refused = await queue.lease(offer);
    assert.equal(refused, null);
    const reason = await queue.jobHold(child.id, [worker]);
    assert.match(reason ?? '', /Claude/i);
    const resumed = await queue.lease({
      ...offer,
      unavailable: unavailableExcept('codex', 'claude'),
    });
    assert.equal(resumed?.id, child.id);
    assert.equal(resumed.provider, 'claude');
    await reviews.tick();
    const saved = await jobs.get(root.id);
    assert.equal(saved.autopilot?.status, stage);
    assert.equal(saved.autopilot?.approvalId, undefined);
  });
}

it('requires an approved review even after automatic triage approval', async t => {
  for (const autoQueue of [false, true]) {
    await t.test(`autoQueue ${autoQueue}`, async () => {
      await using db = await createTestServices();
      const { root, item } = await startTriage(db, { autoQueue });
      const { reviews, jobs, kv } = db.services;
      await finish(
        db,
        block('vespiary-triage', {
          version: 1,
          inspected,
          head,
          status: 'complete',
          answers: [shipAnswer(item)],
        })
      );
      await reviews.tick();
      const saved = await jobs.get(root.id);
      const enrollments = await kv.keys('merge.reviews');
      assert.equal(saved.autopilot?.approvedSha, head);
      assert.equal(enrollments.length, 0);
    });
  }
});

it('approves disputed fixes using the correct Git comparison', async t => {
  const source = await createSourceRepo();
  t.after(() => rm(source, { recursive: true, force: true, maxRetries: 3 }));
  const baseCommit = git(source, ['rev-parse', 'HEAD']);
  await mkdir(join(source, 'src'));
  const commits = [];
  for (const value of ['initial', 'changed']) {
    await writeFile(join(source, paths[0]), value);
    git(source, ['add', paths[0]]);
    git(source, ['commit', '-m', value]);
    commits.push(git(source, ['rev-parse', 'HEAD']));
  }
  const [initial, changed] = commits;
  for (const commit of commits) {
    await t.test(commit === changed ? 'changed' : 'unchanged', async () => {
      await using db = await createTestServices();
      const { reviews, settings, queue, jobs } = db.services;
      const root = await setup(db, { convergence: 'converge' }, 'topic', {
        checkout: { commit: initial, baseCommit },
      });
      await settings.update('swarm', { fallbacks: ['claude'] });
      await reviews.tick();
      const original = await finish(db, report(initial, [finding()]), {
        baseCommit: initial,
        model: 'original',
      });
      await reviews.tick();
      await finish(
        db,
        'B1 disputed: the guard rejects the missing input\nChecks: passed',
        { commit, baseCommit: initial }
      );
      await reviews.tick();
      const [child] = await queue.list({ state: 'queued' });
      assert.notEqual(child.provider, original.provider);
      assert.match(child.prompt, new RegExp(`against ${baseCommit}`));
      assert.equal(child.metadata.reviewBase, baseCommit);
      assert.equal(child.metadata.reviewCommit, commit);
      const reviewFiles = await reviewPaths(
        child.metadata.reviewBase,
        child.metadata.reviewCommit,
        async args => git(source, args)
      );
      assert.deepEqual(reviewFiles, paths);
      await finish(
        db,
        `B1 dismissed: checked the guard\n${report(commit, [])}`,
        { baseCommit: commit, reviewFiles }
      );
      await reviews.tick();
      const saved = await jobs.get(root.id);
      assert.equal(saved.autopilot?.status, 'approved');
    });
  }
});

for (const waiting of [false, true]) {
  it(`chooses an independent target offered by a worker (already queued: ${waiting})`, async () => {
    await using t = await createTestServices();
    const { queue, nodes, settings } = t.services;
    await settings.update('swarm', { fallbacks: ['claude', 'codex', 'grok'] });
    const worker = await nodes.register({
      id: 'node',
      name: 'worker',
      role: 'member',
      version: '1',
    });
    const primary = await nodes.register({
      id: 'primary',
      name: 'primary',
      role: 'member',
      capacity: 0,
      version: '1',
    });
    await queue.lease({ nodeId: primary.id, capacity: 0, unavailable: {} });
    const offer = {
      nodeId: worker.id,
      unavailable: { claude: 'is signed out' },
    };
    if (!waiting) {
      await queue.lease(offer);
    }
    await startTriage(t, {}, false);
    const [child] = await queue.list({ state: 'queued' });
    assert.equal(child.createdBy, 'review-triage');
    if (waiting) {
      assert.equal(child.provider, 'claude');
    } else {
      assert.equal(child.provider, 'grok');
    }
    const lease = await queue.lease(offer);
    assert.equal(lease?.id, child.id);
    assert.equal(lease.provider, 'grok');
  });
}

for (const [configured, row] of [
  ['swarm', 'fresh'],
  ['project', 'fresh'],
  ['swarm', 'legacy'],
  ['project', 'legacy'],
  ['swarm', 'legacy pinned'],
]) {
  it(`routes a tie-break after Claude signs out (${configured}, ${row})`, async () => {
    await using t = await createTestServices();
    const { queue, nodes, settings } = t.services;
    await settings.update('swarm', { fallbacks: [] });
    const claude = await reviewedAccount(t.services, {
      provider: 'claude',
      label: 'Claude',
      authKind: 'api_key',
      secret: 'test',
    });
    if (configured === 'swarm') {
      await settings.update('swarm', { review: { provider: 'codex' } });
    }
    const { root } = await startTieBreak(t, false, {
      ...(configured === 'project' && { reviewer: { provider: 'codex' } }),
    });
    const [child] = await queue.list({ state: 'queued' });
    assert.equal(child.provider, 'claude');
    if (row !== 'fresh') {
      await t.store.run(
        'UPDATE jobs SET automatic_provider=NULL, account_id=? WHERE id=?',
        [row === 'legacy pinned' ? claude.id : null, child.id]
      );
    }
    await reviewedAccount(t.services, {
      provider: 'grok',
      label: 'Grok',
      authKind: 'api_key',
      secret: 'test',
    });
    const worker = await nodes.register({
      id: 'node',
      name: 'worker',
      role: 'member',
      version: '1',
    });
    const offer = {
      nodeId: worker.id,
      unavailable: {
        ...unavailableExcept('codex', 'grok'),
        claude: 'is signed out',
      },
    };
    const leased = await queue.lease(offer);
    if (row === 'legacy pinned') {
      assert.equal(leased, null);
      const resumed = await queue.lease({
        ...offer,
        unavailable: unavailableExcept('claude', 'grok'),
      });
      assert.equal(resumed?.id, child.id);
      assert.equal(resumed.provider, 'claude');
      assert.equal(resumed.accountId, claude.id);
      return;
    }
    assert.equal(leased?.id, child.id);
    assert.equal(leased.provider, 'grok');
    assert.equal(leased.autopilot?.root, root.id);
  });
}

for (const stage of ['triage', 'tie-break']) {
  for (const availability of ['ready', 'signed out', 'terms pending']) {
    it(`validates a locally disabled Claude reviewer (${stage}, satellite ${availability})`, async () => {
      await using t = await createTestServices();
      const { queue, nodes, settings, jobs } = t.services;
      await settings.update('swarm', { fallbacks: [] });
      await settings.update('providers', { claude: { enabled: false } });
      const offer = {
        nodeId: 'sat',
        noFileProjects: true,
        unavailable: {
          ...unavailableExcept('claude'),
          ...(availability === 'signed out' && { claude: 'is signed out' }),
        },
        pendingTerms: availability === 'terms pending' ? ['claude'] : [],
      };
      const beforeDispatch = async () => {
        await nodes.register({
          id: offer.nodeId,
          name: 'satellite',
          role: 'satellite',
          version: '1',
        });
        const leased = await queue.lease(offer);
        assert.equal(leased, null);
      };
      const start =
        stage === 'triage'
          ? startTriage(t, {}, false, beforeDispatch)
          : startTieBreak(t, false, {}, beforeDispatch);
      const { root } = await start;
      const [child] = await queue.list({ state: 'queued' });
      if (availability !== 'ready') {
        assert.equal(child, undefined);
        const saved = await jobs.get(root.id);
        assert.equal(saved.autopilot?.status, 'needs owner');
        return;
      }
      assert.equal(child?.provider, 'claude');
      const lease = await queue.lease(offer);
      assert.equal(lease?.id, child.id);
    });
  }
}

it('recovers waiting triage using a satellite login without a fallback list', async () => {
  await using t = await createTestServices();
  const { queue, nodes, settings } = t.services;
  await startTriage(t);
  const [child] = await queue.list({ state: 'queued' });
  assert.equal(child.provider, 'claude');
  await settings.update('swarm', { fallbacks: [] });
  await nodes.register({
    id: 'node',
    role: 'satellite',
    version: '1',
    name: 'worker',
  });
  const request = {
    nodeId: 'node',
    noFileProjects: true,
    unavailable: { ...unavailableExcept('codex'), claude: 'is signed out' },
  };
  const held = await queue.lease({
    ...request,
    pendingTerms: ['ready:codex:original'],
  });
  assert.equal(held, null);
  const lease = await queue.lease({
    ...request,
    unavailable: {
      ...unavailableExcept('codex', 'opencode', 'grok'),
      claude: 'is signed out',
    },
    pendingTerms: ['ready:opencode:held', 'opencode', 'ready:grok:other'],
  });
  assert.equal(lease?.id, child.id);
  assert.equal(lease.provider, 'grok');
  assert.equal(lease.metadata.fallback.from, 'claude');
});
