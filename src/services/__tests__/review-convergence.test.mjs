import assert from 'node:assert/strict';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { it } from 'node:test';

import { providerId } from '#config/fields.mjs';
import { invalid, unavailable } from '#core/errors.mjs';
import { uncommittedNotice } from '#executor/unpushed.mjs';
import { reviewPaths } from '#executor/worktree.mjs';
import { digest } from '#git/queue-policy.mjs';
import { JOB_PROMPT_MAX, RESULT_TEXT_MAX } from '#services/constants.mjs';
import { parseVerdict } from '#services/review/verdict.mjs';
import {
  boundResultText,
  fingerprint,
  parseFindings,
} from '#src/review/contract.mjs';
import { classify, needsTriage } from '#src/review/convergence.mjs';
import { parseTriage } from '#src/review/triage.mjs';
import { backfill } from '#store/migrations/060_review_convergence_mode.mjs';
import { createSourceRepo, git } from '#test/executor.mjs';
import { chains } from '#test/review-chains.mjs';
import { createTestServices } from '#test/services.mjs';

import {
  approved as approvalReport,
  block,
  by,
  changes,
  finding,
  finish,
  head,
  inspected,
  next,
  awaitRetry,
  paths,
  report,
  setup,
} from './review-fixtures.mjs';

/** @import {Finding} from '#src/review/contract.mjs' */
/** @import {ApprovalDecision} from '#services/types.d.ts' */
/** @import {TestServices} from '#test/types.d.ts' */

it('validates version, checkout, fingerprint and unique sites in the terminal block', () => {
  const item = finding();
  assert.deepEqual(parseFindings(report(head, [item]), head, paths), [item]);
  assert.equal(
    fingerprint({ ...item, location: { ...item.location, line: 29 } }),
    item.id
  );
  assert.equal(
    parseFindings(report(head, []), head, [...paths, 'b', 'c']),
    undefined
  );
  assert.equal(parseFindings(report(head, []), head, undefined), undefined);
  for (const key of ['symbol', 'file']) {
    const bad = finding({
      location: { ...item.location, [key]: 'first\nsecond' },
    });
    assert.equal(parseFindings(report(head, [bad]), head, paths), undefined);
  }
  for (const malformed of [
    `VERDICT: APPROVED ${head}`,
    report(next, [item]),
    report(head, [item, item]),
    report(head, [{ ...item, id: next }]),
    block('vespiary-review', {
      version: 2,
      head,
      status: 'complete',
      findings: [],
    }),
    report(head, [{ ...item, severity: /** @type {any} */ ('blocker') }]),
    `${report(head, [])}\ntrailing`,
  ]) {
    assert.equal(parseFindings(malformed, head, paths), undefined);
  }
});

it('recovers missing review evidence from the pinned diff on the leader', async t => {
  const source = await createSourceRepo();
  t.after(() => rm(source, { recursive: true, force: true, maxRetries: 3 }));
  const baseCommit = git(source, ['rev-parse', 'HEAD']);
  await mkdir(join(source, 'src'));
  await writeFile(join(source, paths[0]), 'feature');
  await writeFile(join(source, 'a b'), 'second');
  git(source, ['add', '.']);
  git(source, ['commit', '-m', 'two paths']);
  const commit = git(source, ['rev-parse', 'HEAD']);
  const files = ['a b', ...paths];
  const complete = report(commit, [], files);
  for (const [name, text, verdict] of [
    ['approval', complete, 'APPROVED'],
    ['blocker', report(commit, [finding()], [0, 1]), 'CHANGES REQUESTED'],
    ['missing path', report(commit, []), 'review failed'],
    ['unknown path', report(commit, [], ['other', ...paths]), 'review failed'],
    ['wrong head', report(next, [], files), 'review failed'],
    ['unavailable base', complete, 'review failed'],
  ]) {
    await t.test(name, async () => {
      await using db = await createTestServices();
      const { projects, reviews, queue, jobs } = db.services;
      const root = await setup(db, { convergence: 'converge' }, 'topic', {
        checkout: {
          commit,
          baseCommit: name === 'unavailable base' ? head : baseCommit,
        },
      });
      await projects.update(root.projectId, { source });
      await reviews.tick();
      const lease = await queue.lease({ nodeId: 'node' });
      assert.ok(lease);
      const review = await queue.complete(lease.id, lease.leaseToken, {
        resultText: text,
        metadata: { baseCommit: commit },
      });
      assert.equal(review.metadata.verdict, verdict);
      if (name === 'unavailable base') {
        assert.match(
          review.metadata.reviewFailure,
          /update the executor node/i
        );
      } else {
        assert.deepEqual(review.metadata.reviewFiles, files);
      }
      const saved = await jobs.latestReview(root.id);
      assert.equal(saved?.metadata.verdict, verdict);
      await reviews.tick();
      const work = await jobs.get(root.id);
      assert.equal(work.autopilot?.history?.[0].verdict, verdict);
    });
  }
});

it('retains the review job’s five-file evidence when rereading an approval', async () => {
  await using t = await createTestServices();
  const commit = '39063f882cfea273761e446ef5e6aca2adf9ba99';
  const baseCommit = 'a473094ae1e9736db7f11101724b409d7a18a1e9';
  const reviewFiles = [
    'CHANGELOG.md',
    'web/css/app.css',
    'web/js/components/__tests__/notification-read.stories.mjs',
    'web/js/components/__tests__/notifications.stories.mjs',
    'web/js/lib/inbox-selection.mjs',
  ];
  const root = await setup(t, { convergence: 'converge' }, 'topic', {
    checkout: { commit, baseCommit },
  });
  const { reviews, jobs } = t.services;
  await reviews.tick();
  const text = block('vespiary-review', {
    version: 1,
    head: commit,
    status: 'complete',
    inspected: {
      sha: commit,
      files: reviewFiles,
      checks: [{ command: 'npm run typecheck', result: 'Passed' }],
    },
    findings: [],
  }).replace('Completed inspection.', 'APPROVED');
  const review = await finish(t, text, { baseCommit: commit, reviewFiles });
  assert.equal(review.metadata.verdict, 'APPROVED');
  const saved = await jobs.latestReview(root.id);
  assert.equal(saved?.metadata.verdict, 'APPROVED');
  assert.equal(saved?.metadata.reviewedSha, commit);
  await reviews.tick();
  const work = await jobs.get(root.id);
  assert.equal(work.autopilot?.status, 'approved');
});

it('rejects partial path and index evidence even when most files are covered', async () => {
  await using t = await createTestServices();
  const root = await setup(t, { convergence: 'converge' });
  await t.services.reviews.tick();
  const reviewFiles = ['a', 'b', 'c'];
  for (const files of [
    ['a', 'b'],
    [0, 2],
    ['a', 'b', 'b'],
    [0, 1, 3],
    [0, 'b', 2],
    ['a', 'b', 'x'],
  ]) {
    assert.equal(
      parseFindings(
        block('vespiary-review', {
          version: 1,
          head,
          status: 'complete',
          inspected: { ...inspected, files },
          findings: [],
        }),
        head,
        reviewFiles
      ),
      undefined
    );
  }
  const review = await finish(t, report(head, []), {
    baseCommit: head,
    reviewFiles: [...paths, 'b'],
  });
  assert.equal(
    review.metadata.reviewFailure,
    'inspected.files covers 1 of 2 changed files.'
  );
  assert.equal(review.metadata.reviewedSha, null);
  await t.services.reviews.tick();
  const saved = await t.services.jobs.get(root.id);
  assert.equal(
    saved.autopilot?.history?.[0].reviewFailure,
    review.metadata.reviewFailure
  );
});

it('records a complete converge review with no findings as approved', async () => {
  await using t = await createTestServices();
  const root = await setup(t, { convergence: 'converge' });
  await t.services.reviews.tick();
  const review = await finish(t, report(head, []));
  assert.equal(review.metadata.verdict, 'APPROVED');
  assert.equal(review.metadata.reviewedSha, head);
  assert.equal(review.metadata.reviewBlocked, false);
  await t.services.reviews.tick();
  const work = await t.services.jobs.get(root.id);
  assert.equal(work.autopilot?.status, 'approved');
  assert.equal(work.autopilot.history?.[0].finishedAt, review.finishedAt);
});

it('applies the release bar and records the deciding rule', () => {
  /** @type {[Partial<Finding>, boolean, string][]} */
  const cases = [
    [{ origin: 'out-of-scope' }, false, 'out-of-scope'],
    [
      { reachable: 'multi-actor race', origin: 'introduced-by-fix' },
      false,
      'concurrent-actors',
    ],
    [{ class: 'test-gap', severity: 'low' }, false, 'below-release-bar'],
    [{ class: 'logic', severity: 'high' }, false, 'below-release-bar'],
    [
      { class: 'logic', severity: 'critical', reproduction: null },
      false,
      'below-release-bar',
    ],
    [
      { class: 'draft-loss', severity: 'critical', reproduction: null },
      true,
      'high-impact-ordinary-flow',
    ],
    [
      { severity: 'high', reachable: 'admin-only', reproduction: null },
      false,
      'below-release-bar',
    ],
    [
      { class: 'access-control', severity: 'medium', reachable: 'admin-only' },
      true,
      'reproduced-release-class',
    ],
    [
      { class: 'crash-wedge', severity: 'medium', reproduction: null },
      false,
      'below-release-bar',
    ],
    [{ origin: 'previous-unfixed', class: 'docs' }, false, 'below-release-bar'],
    [
      { origin: 'introduced-by-fix', class: 'logic' },
      true,
      'introduced-by-fix',
    ],
  ];
  for (const [override, blocks, rule] of cases) {
    assert.deepEqual(classify(finding(override), false, []), {
      ...finding(override),
      blocks,
      rule,
    });
  }
  const item = finding({ class: 'logic', severity: 'low' });
  assert.equal(classify(item, true, []).blocks, true);
  assert.equal(classify(item, false, [item]).rule, 'previous-unfixed');
  const renamed = finding({
    class: 'logic',
    severity: 'low',
    origin: 'previous-unfixed',
    location: { ...item.location, symbol: 'persist', line: 40 },
  });
  assert.equal(classify(renamed, false, [item]).rule, 'previous-unfixed');
  const reclassified = finding({
    class: 'other',
    severity: 'low',
    origin: 'previous-unfixed',
    reproduction: null,
  });
  assert.equal(classify(reclassified, false, [item]).rule, 'previous-unfixed');
  const elsewhere = finding({
    class: 'logic',
    severity: 'low',
    origin: 'previous-unfixed',
    reproduction: null,
    location: { ...item.location, file: 'src/other.mjs', symbol: 'load' },
  });
  assert.equal(classify(elsewhere, false, [item]).rule, 'below-release-bar');
  assert.equal(needsTriage([1, 2], 4), false);
  assert.equal(needsTriage([1, 2, 1], 4), true);
  assert.equal(needsTriage([3, 1, 2], 4), false);
  assert.equal(needsTriage([3, 3, 3, 3], 4), true);
});

it('repairs missing inspection evidence and files a downgraded finding against the pinned head', async () => {
  await using t = await createTestServices();
  const root = await setup(t, { convergence: 'converge' });
  const { reviews, queue, jobs, followups } = t.services;
  await reviews.tick();
  await finish(
    t,
    block('vespiary-review', {
      version: 1,
      head,
      status: 'complete',
      findings: [],
    })
  );
  await reviews.tick();
  await awaitRetry(t, 15000);
  const [repair] = await queue.list();
  assert.match(repair.prompt, /inspected/);
  assert.match(repair.prompt, /missing or invalid structured findings block/);
  await finish(t, report(head, [finding()]));
  await reviews.tick();
  const [fix] = await queue.list();
  assert.equal(fix.title, 'Fix work');
  assert.equal(fix.autopilot?.root, root.id);
  await assert.rejects(
    queue.enqueue(
      {
        project: root.projectId,
        parentId: root.id,
        title: 'duplicate',
        prompt: 'edit',
      },
      by
    ),
    /already manages/
  );
  await finish(t, 'B1 fixed: tests/save.test.mjs', { commit: next });
  await reviews.tick();
  const [verification] = await queue.list();
  assert.equal(verification.metadata.reviewBase, head);
  assert.ok(verification.prompt.includes(`against ${head}`));
  await finish(
    t,
    report(next, [
      finding({ class: 'stale-write', reachable: 'multi-actor race' }),
      finding({
        class: 'stale-write',
        reachable: 'multi-actor race',
        location: { ...finding().location, file: 'src/other.mjs' },
      }),
    ]),
    { baseCommit: next }
  );
  await reviews.tick();
  const approved = await jobs.get(root.id);
  assert.equal(approved.autopilot?.approvedSha, next);
  assert.deepEqual(approved.autopilot?.counts, [1, 0]);
  assert.equal(
    approved.autopilot?.history?.at(-1)?.findings?.[0].rule,
    'concurrent-actors'
  );
  const scope = { projects: [root.projectId] };
  const open = await followups.counts(scope);
  const hidden = await followups.counts({ projects: [] });
  assert.deepEqual(open, { person: 0, agents: 2 });
  assert.deepEqual(hidden, { person: 0, agents: 0 });
  const page = await followups.list(scope, { limit: 2 });
  assert.equal(page.items.length, 2);
  const [item, exported] = page.items;
  await followups.update(scope, exported.id, 'owner', {
    issueUrl: 'https://github.com/example/repo/issues/1',
  });
  const afterExport = await followups.counts(scope);
  assert.equal(afterExport.agents, 1);
  const unexported = await followups.list(scope, { limit: 2 });
  assert.deepEqual(
    unexported.items.map(entry => entry.id),
    [item.id]
  );
  await assert.rejects(followups.get({ projects: [] }, item.id), /not found/);
  assert.equal(item.issueUrl, null);
  const queued = await followups.queueJob(scope, [item.id], { by: 'owner' });
  const job = await jobs.get(queued.jobId);
  assert.ok(job.prompt.includes(item.finding.suggestion));
  const afterQueue = await followups.counts(scope);
  assert.equal(afterQueue.agents, 0);
  const unclaimed = await followups.list(scope, { limit: 2 });
  assert.deepEqual(unclaimed.items, []);
  await assert.rejects(
    followups.queueJob(scope, [item.id], { by: 'owner' }),
    /open/
  );
  const dismissed = await followups.update(scope, item.id, 'owner', {
    reason: 'Covered elsewhere',
  });
  assert.equal(dismissed.jobId, queued.jobId);
  assert.equal(dismissed.dismissalReason, 'Covered elsewhere');
  assert.equal(dismissed.dismissedBy, 'owner');
  assert.ok(dismissed.dismissedAt);
  const count = await followups.counts(scope);
  assert.equal(count.agents, 0);
});

/** @param {TestServices} t - Replay store
 * @param {number} index - Zero-based round
 * @param {number} count - Observed blockers
 * @param {{kind:Finding['class'],detail?:string}} options - Fixture classification and evidence */
async function replayRound(t, index, count, { kind, detail }) {
  const { reviews, queue } = t.services;
  const [work] = await queue.list();
  if (index === 2) {
    assert.match(work.prompt, /CLASS SWEEP/);
    assert.match(work.prompt, /site_0_0/);
    assert.match(work.prompt, /site_1_0/);
  }
  if (index > 0) {
    const row = await t.services.jobs.get(work.autopilot?.root ?? '');
    const last = row.autopilot?.history?.at(-1);
    const outcomes =
      last?.blockers.map((_, n) => `B${n + 1} fixed: regressions.test.mjs`) ??
      [];
    const sites =
      last?.sweep?.map(
        item => `Sweep site: ${item.location.file}#${item.location.symbol}`
      ) ?? [];
    await finish(t, [...outcomes, ...sites].join('\n'), {
      commit: (index + 10).toString(16).repeat(40),
    });
    await reviews.tick();
  }
  const commit = index === 0 ? head : (index + 10).toString(16).repeat(40);
  const issues = Array.from({ length: count }, (_, n) =>
    finding({
      class: kind,
      ...(detail && { reproduction: detail, suggestion: detail }),
      location: {
        file: 'src/feature.mjs',
        symbol: `site_${index}_${n}`,
        component: 'editor',
        line: 12 + n,
      },
    })
  );
  await finish(t, report(commit, issues), { baseCommit: commit });
  await reviews.tick();
}

for (const [name, kind, counts] of chains) {
  it(`replays ${name} into approval or triage within four rounds`, async () => {
    await using t = await createTestServices();
    const root = await setup(t, { convergence: 'converge' });
    await t.services.settings.update('swarm', { fallbacks: ['claude'] });
    await t.services.reviews.tick();
    for (const [index, count] of counts.slice(0, 4).entries()) {
      await replayRound(t, index, count, { kind });
      const job = await t.services.jobs.get(root.id);
      if (['approved', 'triage'].includes(job.autopilot?.status ?? '')) {
        return;
      }
    }
    assert.fail('Chain did not enter approval or triage');
  });
}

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
    { project: project.id, title: 'work', prompt: 'edit', branch: 'topic' },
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

it('backs off twice before marking a failed fix stuck', async () => {
  await using t = await createTestServices();
  const root = await setup(t, { convergence: 'converge' });
  const { reviews, queue, jobs } = t.services;
  await reviews.tick();
  await finish(t, report(head, [finding()]));
  await reviews.tick();
  for (const delay of [15000, 30000, 0]) {
    const job = await queue.lease({ nodeId: 'node' });
    assert.ok(job);
    await queue.fail(job.id, job.leaseToken, {
      error: 'runner failed',
      retryable: false,
    });
    await reviews.tick();
    if (delay) {
      const queued = await queue.list({ state: 'queued' });
      assert.equal(queued.length, 0);
      t.clock.advance(delay);
      await reviews.tick();
    }
  }
  const stuck = await jobs.get(root.id);
  assert.equal(stuck.autopilot?.status, 'stuck');
  assert.ok(
    t
      .eventsOf('alert')
      .some(event => /two retries/.test(String(event.data.text)))
  );
});

it('leaves a finished fix without a commit to the owner', async () => {
  await using t = await createTestServices();
  const root = await setup(t, { convergence: 'converge' });
  const { reviews, queue, jobs } = t.services;
  await reviews.tick();
  await finish(t, report(head, [finding()]));
  await reviews.tick();
  const job = await queue.lease({ nodeId: 'node' });
  assert.ok(job);
  const node = /** @type {any} */ ({
    config: { cluster: { nodeName: 'node' } },
  });
  await queue.fail(job.id, job.leaseToken, {
    error: uncommittedNotice(node, 'signing failed', 'refs/vespiary/kept'),
    retryable: false,
  });
  for (const delay of [15000, 30000]) {
    await reviews.tick();
    t.clock.advance(delay);
  }
  await reviews.tick();
  const failed = await jobs.get(job.id);
  assert.equal(failed.state, 'failed');
  const { autopilot } = await jobs.get(root.id);
  assert.equal(autopilot?.status, 'fix failed');
});

it('waits for the saved branch to publish before dispatching its review', async () => {
  await using t = await createTestServices();
  const { projects, queue, reviews, jobs } = t.services;
  const project = await projects.create({
    name: 'publish',
    sourceKind: 'git',
    source: 'https://example.org/org/repo.git',
    defaultBranch: 'main',
    pushBranches: true,
  });
  const root = await queue.enqueue(
    { project: project.id, title: 'publish', prompt: 'edit' },
    by
  );
  const lease = await queue.lease({ nodeId: 'node' });
  assert.ok(lease);
  const branch = `vespiary/${root.id}`;
  await queue.markRunning(lease.id, lease.leaseToken, { branch });
  await queue.complete(lease.id, lease.leaseToken, {
    resultText: 'saved',
    metadata: {
      commit: head,
      commits: 1,
      pushed: false,
      gitError: 'host unavailable',
    },
  });
  await reviews.tick();
  const pending = await queue.list({ state: 'queued' });
  assert.equal(pending.length, 0);
  let attempts = 0;
  /** @param {string} id - Saved work */
  const push = async id => {
    attempts += 1;
    const job = await jobs.get(id);
    return jobs.recordPush(
      job,
      attempts === 1 ? 'host still unavailable' : null
    );
  };
  await reviews.recoverPushes('other', push);
  await reviews.recoverPushes('node', push);
  await reviews.recoverPushes('node', push);
  assert.equal(attempts, 1);
  t.clock.advance(15000);
  await reviews.recoverPushes('node', push);
  await reviews.tick();
  const [review] = await queue.list();
  assert.equal(attempts, 2);
  assert.equal(review.baseRef, head);
});

it('waits for a login without giving up or repeating its alert', async () => {
  await using t = await createTestServices();
  const { projects, queue, reviews, jobs } = t.services;
  const project = await projects.create({
    name: 'login',
    sourceKind: 'git',
    source: 'https://example.org/org/repo.git',
    defaultBranch: 'main',
    pushBranches: true,
  });
  const root = await queue.enqueue(
    { project: project.id, title: 'login', prompt: 'edit' },
    by
  );
  const lease = await queue.lease({ nodeId: 'node' });
  assert.ok(lease);
  await queue.markRunning(lease.id, lease.leaseToken, {
    branch: `vespiary/${root.id}`,
  });
  await queue.complete(lease.id, lease.leaseToken, {
    resultText: 'saved',
    metadata: { commit: head, commits: 1, pushed: false, gitError: 'expired' },
  });
  let login = false;
  let attempts = 0;
  /** @param {string} id - Saved work */
  const push = async id => {
    attempts += 1;
    const job = await jobs.get(id);
    const recorded = await jobs.recordPush(job, login ? null : 'expired');
    if (!login) {
      throw unavailable('expired');
    }
    return recorded;
  };
  for (let round = 1; round <= 12; round++) {
    await reviews.recoverPushes('node', push);
    await reviews.recoverPushes('node', push);
    assert.equal(attempts, round);
    await reviews.tick();
    const waiting = await jobs.get(root.id);
    assert.equal(waiting.autopilot?.status, 'pending');
    t.clock.advance(5 * 60_000);
  }
  assert.equal(t.eventsOf('alert').length, 1);
  login = true;
  await reviews.recoverPushes('node', push);
  await reviews.tick();
  const [review] = await queue.list();
  assert.equal(review.baseRef, head);
});

for (const [role, status] of /** @type {const} */ ([
  ['standalone', 'pending'],
  ['satellite', 'stuck'],
])) {
  it(`waits for the first push of a node that is busy, but not of a satellite (${role})`, async () => {
    await using t = await createTestServices();
    const { projects, queue, reviews, jobs, nodes } = t.services;
    const project = await projects.create({
      name: 'busy',
      sourceKind: 'git',
      source: 'https://example.org/org/repo.git',
      defaultBranch: 'main',
      pushBranches: true,
    });
    await nodes.register({ id: 'node', name: 'node', role, version: '0' });
    const job = await queue.enqueue(
      { project: project.id, title: 'work', prompt: 'edit' },
      by
    );
    const lease = await queue.lease({ nodeId: 'node' });
    assert.ok(lease);
    await queue.markRunning(lease.id, lease.leaseToken, { branch: 'topic' });
    await queue.complete(lease.id, lease.leaseToken, {
      resultText: 'saved',
      metadata: { commit: head, commits: 1, pushed: false },
    });
    // The push of another job hangs meanwhile.
    t.clock.advance(200_000);
    await nodes.heartbeat('node');
    await reviews.tick();
    const waiting = await jobs.get(job.id);
    assert.equal(waiting.autopilot?.status, status);
    t.clock.advance(200_000);
    await reviews.tick();
    const gone = await jobs.get(job.id);
    assert.equal(gone.autopilot?.status, 'stuck');
  });
}

it('stops automatic repairs after three invalid contracts', async () => {
  await using t = await createTestServices();
  const root = await setup(t, { convergence: 'converge' });
  const { reviews, jobs, queue } = t.services;
  await reviews.tick();
  await finish(t, 'missing contract');
  await reviews.tick();
  await awaitRetry(t, 15000);
  await finish(t, report(next, []));
  await reviews.tick();
  await awaitRetry(t, 30000);
  await finish(t, report(next, []));
  await reviews.tick();
  const waiting = await jobs.get(root.id);
  assert.match(
    waiting.autopilot?.reason ?? '',
    /Invalid review output. Reported head differs from the pinned head/
  );
  const pending = await queue.list({ state: 'queued' });
  assert.equal(pending.length, 0);
});

/** @param {Finding} item - Triaged finding */
const shipAnswer = item => ({
  id: item.id,
  severity: 'low',
  reachable: 'multi-actor race',
  ship: true,
  justification: 'Requires concurrent changes in two tabs.',
});

/** @param {TestServices} t - Review store
 * @param {Record<string, unknown>} [options] - Project review options
 * @param {boolean} [fallback] - Configure an independent target */
async function startTriage(t, options = {}, fallback = true) {
  const root = await setup(t, {
    convergence: 'converge',
    softLimit: 1,
    autoShipWhenTriaged: true,
    ...options,
  });
  const { reviews, settings } = t.services;
  if (fallback) {
    await settings.update('swarm', { fallbacks: ['claude'] });
  }
  const item = finding();
  await reviews.tick();
  const original = await finish(t, report(head, [item]), {
    baseCommit: head,
    model: 'original',
  });
  await reviews.tick();
  return { root, original, item };
}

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

it('requires complete, consistent evidence from review and triage', async t => {
  for (const stage of ['review', 'triage']) {
    await t.test(stage, async st => {
      const triage = stage === 'triage';
      const parse = triage
        ? (/** @type {string} */ text) =>
            parseTriage(text, head, [finding().id], paths)
        : (/** @type {string} */ text) => parseFindings(text, head, paths);
      const payload = {
        version: 1,
        inspected,
        head,
        ...(triage ? { answers: [shipAnswer(finding())] } : { findings: [] }),
      };
      assert.equal(parse(block(`vespiary-${stage}`, payload)), undefined);
      assert.equal(
        parse(block(`vespiary-${stage}`, { ...payload, status: 'incomplete' })),
        undefined
      );
      const complete = block(`vespiary-${stage}`, {
        ...payload,
        status: 'complete',
      });
      assert.ok(parse(complete));
      for (const evidence of [
        undefined,
        {},
        { ...inspected, sha: next },
        { ...inspected, files: [] },
        { ...inspected, files: ['fake'] },
        { ...inspected, files: [...paths, ...paths] },
        { ...inspected, checks: [] },
        { ...inspected, checks: [{ command: 'test', result: ' ' }] },
      ]) {
        assert.equal(
          parse(
            block(`vespiary-${stage}`, {
              ...payload,
              status: 'complete',
              inspected: evidence,
            })
          ),
          undefined
        );
      }
      assert.ok(
        parse(
          complete.replace(
            'Completed inspection.',
            'I could not run the test suite.'
          )
        )
      );
      for (const contradiction of [
        'I could not inspect the code.',
        'I did not have access to the checkout.',
        `The ${stage} was incomplete.`,
      ]) {
        assert.equal(
          parse(complete.replace('Completed inspection.', contradiction)),
          undefined
        );
      }
      for (const [prose, valid] of /** @type {const} */ ([
        [`I wasn't able to perform the ${stage}.`, false],
        ["I wasn't able to access the repository.", false],
        ["I wasn't able to inspect the code.", false],
        ['I did not look at the diff.', false],
        ['I was not able to look at the diff.', false],
        ['I have no access to the checkout.', false],
        [`The ${stage} could not be completed.`, false],
        [`I'm not going to perform this ${stage}.`, false],
        ['I lack access to the repository.', false],
        ['I was unable to open any files.', false],
        [`I was unable to perform the ${stage}.`, false],
        [`We declined to carry out the ${stage}.`, false],
        ['I **could not** inspect the code.', false],
        [`I could not finish\n> the **${stage}**.`, false],
        [
          'I reviewed the entire diff. I did not perform live integration tests.',
          true,
        ],
        ['We could not verify the test results.', true],
        ['I did not review the test output.', true],
      ])) {
        await st.test(prose, () => {
          assert.deepEqual(
            {
              legacy: parseVerdict(`APPROVED\n${prose}`, head, head).verdict,
              structured: Boolean(
                parse(complete.replace('Completed inspection.', prose))
              ),
            },
            { legacy: valid ? 'APPROVED' : 'review failed', structured: valid }
          );
        });
      }
    });
  }
});

it('distinguishes reviewer refusals from failures described in findings', async t => {
  const item = finding();
  const review = report(head, [item]);
  const triage = block('vespiary-triage', {
    version: 1,
    inspected,
    head,
    status: 'complete',
    answers: [shipAnswer(item)],
  });
  for (const [prose, valid] of /** @type {const} */ ([
    ['I could not inspect the source.', false],
    ['I cannot review these changes.', false],
    ['Unable to inspect the code.', false],
    ['I could not inspect [the code](src).', false],
    ['We did not review [the source files][source].', false],
    [
      'I inspected the entire diff. I did not open the file picker during the test.',
      true,
    ],
    ['I did not open the file.', false],
    ['The worker failed to read the file.', true],
    ['The daemon cannot access the checkout.', true],
    ['The worker was\nunable to inspect the source.', true],
    ['No source was inspected.', false],
    ['I approved without inspecting the code.', false],
    ['The UI closes without reviewing the code.', true],
  ])) {
    await t.test(prose, () => {
      const defect = `1. src/a.mjs:5 ${prose}\nRelease blocker: yes`;
      const legacy = valid
        ? `CHANGES REQUESTED\n${defect}`
        : `APPROVED\n${prose}`;
      const result = parseVerdict(legacy, head, head);
      assert.deepEqual(
        {
          verdict: result.verdict,
          blockers: result.blockers,
          review: parseFindings(
            review.replace('Completed inspection.', prose),
            head,
            paths
          ),
          triage: parseTriage(
            triage.replace('Completed inspection.', prose),
            head,
            [item.id],
            paths
          ),
        },
        {
          verdict: valid ? 'CHANGES REQUESTED' : 'review failed',
          blockers: valid ? [defect] : [],
          review: valid ? [item] : undefined,
          triage: valid ? [shipAnswer(item)] : undefined,
        }
      );
    });
  }
});

/** @param {TestServices} db - Review store
 * @param {boolean} fallback - Configure an independent target */
async function startTieBreak(db, fallback) {
  const root = await setup(db);
  const { reviews, settings } = db.services;
  if (fallback) {
    await settings.update('swarm', { fallbacks: ['claude'] });
  }
  await reviews.tick();
  const original = await finish(db, changes, {
    baseCommit: head,
    model: 'original',
  });
  await reviews.tick();
  await finish(db, 'B1 disputed: the guard rejects the missing input', {
    commit: head,
  });
  await reviews.tick();
  return { root, original };
}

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

it('bounds structured output and continuation prompts while keeping completed rounds', async t => {
  for (const stage of ['review', 'triage']) {
    await t.test(`${stage} result budget`, () => {
      const items = Array.from({ length: 40 }, (_, line) =>
        finding({
          location: {
            component: 'editor',
            file: 'src/feature.mjs',
            symbol: `site${line}`,
            line: line + 1,
          },
        })
      );
      const normal =
        stage === 'review'
          ? report(head, items)
          : block('vespiary-triage', {
              version: 1,
              inspected,
              head,
              status: 'complete',
              answers: items.map(shipAnswer),
            });
      const parse =
        stage === 'review'
          ? (/** @type {string} */ text) => parseFindings(text, head, paths)
          : (/** @type {string} */ text) =>
              parseTriage(
                text,
                head,
                items.map(item => item.id),
                paths
              );
      assert.equal(parse(normal)?.length, items.length);
      const field = stage === 'review' ? 'suggestion' : 'justification';
      const oversized = normal.replaceAll(
        new RegExp(`"${field}":"[^"]+"`, 'g'),
        `"${field}":"${'é'.repeat(1400)}"`
      );
      assert.equal(parse(oversized), undefined);
      const padded = `${normal.padEnd(RESULT_TEXT_MAX, ' ')}Trailing text`;
      const bounded = boundResultText(padded);
      assert.ok(bounded.length <= RESULT_TEXT_MAX);
      assert.match(bounded, / … \(cut, \d+ more characters\)/);
      assert.equal(parse(bounded), undefined);
    });
  }
  for (const dispatchFails of [false, true]) {
    await t.test(
      dispatchFails ? 'dispatch rejection' : 'four large rounds',
      async st => {
        await using db = await createTestServices();
        const { reviews, queue, settings, jobs } = db.services;
        const root = await setup(db, { convergence: 'converge' });
        await settings.update('swarm', { fallbacks: ['claude'] });
        await reviews.tick();
        if (dispatchFails) {
          const enqueue = queue.enqueue;
          /** @type {typeof enqueue} */
          const rejectTriage = async (input, actor) => {
            if (actor.by === 'review-triage') {
              throw invalid('Dispatch rejected by queue');
            }
            return enqueue(input, actor);
          };
          st.mock.method(queue, 'enqueue', rejectTriage);
        }
        for (let index = 0; index < 4; index++) {
          const detail =
            index === 3 ? 'current reproduction '.repeat(70) : 'x'.repeat(1500);
          await replayRound(db, index, 15, { kind: 'data-loss', detail });
        }
        const saved = await jobs.get(root.id);
        const pilot = saved.autopilot;
        assert.deepEqual(pilot?.counts, [15, 15, 15, 15]);
        assert.equal(pilot?.status, dispatchFails ? 'stuck' : 'triage');
        if (!dispatchFails) {
          const [triage] = await queue.list();
          assert.ok(triage.prompt.length < JOB_PROMPT_MAX);
          assert.match(triage.prompt, /current reproduction/);
          assert.doesNotMatch(triage.prompt, /site_0_0/);
          assert.match(triage.prompt, /Earlier rounds/);
        }
      }
    );
  }
});

it('releases the same-head slot when review or triage exhausts its retries', async t => {
  for (const stage of ['review', 'triage']) {
    await t.test(stage, async () => {
      await using db = await createTestServices();
      let root;
      if (stage === 'triage') {
        const started = await startTriage(db);
        root = started.root;
      } else {
        root = await setup(db, { convergence: 'converge' });
      }
      const { reviews, queue, jobs } = db.services;
      await reviews.tick();
      for (const delay of [15000, 30000, 0]) {
        const lease = await queue.lease({ nodeId: 'node' });
        assert.ok(lease);
        const parked = await queue.fail(lease.id, lease.leaseToken, {
          error: 'Transient reviewer failure',
          retryable: true,
        });
        assert.equal(parked.state, 'parked');
        await reviews.tick();
        if (delay) {
          db.clock.advance(delay);
          await reviews.tick();
        } else {
          const retired = await jobs.get(lease.id);
          assert.equal(retired.state, 'cancelled');
        }
      }
      const saved = await jobs.get(root.id);
      assert.equal(saved.autopilot?.status, 'stuck');
      const fresh = await queue.enqueue(
        {
          project: root.projectId,
          parentId: root.id,
          kind: 'review',
          title: 'Manual review',
          prompt: 'Review the saved commit',
        },
        by
      );
      assert.equal(fresh.baseRef, head);
    });
  }
});

it('gives a review or triage that loses its nodes no second set of free retries', async t => {
  for (const stage of ['review', 'triage']) {
    await t.test(stage, async () => {
      const LEASE_MS = 60_000;
      await using db = await createTestServices({
        queue: { leaseTtlMs: LEASE_MS, backoffMs: () => 0 },
      });
      const start = stage === 'triage' ? startTriage : setup;
      const started = await start(db, { convergence: 'converge' });
      const { id } = 'root' in started ? started.root : started;
      const { reviews, queue, jobs } = db.services;
      let runs = 0;
      for (let tick = 0; tick < 50; tick++) {
        await reviews.tick();
        const lease = await queue.lease({ nodeId: 'node' });
        runs += Number(Boolean(lease));
        db.clock.advance(LEASE_MS + 1);
        await queue.reclaimExpired();
      }
      assert.equal(runs, 4);
      const { autopilot } = await jobs.get(id);
      assert.equal(autopilot?.status, 'stuck');
      assert.match(
        autopilot?.reason ?? '',
        /failed after 3 lost connections\. A node lost its connection/
      );
    });
  }
});

it('expires queued continuations when the saved commit node stays offline', async t => {
  for (const stage of ['review', 'fix', 'triage']) {
    await t.test(stage, async () => {
      await using db = await createTestServices();
      const { reviews, queue, jobs, projects, settings, nodes } = db.services;
      await settings.update('swarm', { fallbacks: ['claude'] });
      const project = await projects.create({
        name: 'local-only',
        sourceKind: 'git',
        source: 'https://example.org/org/repo.git',
        defaultBranch: 'main',
        pushBranches: false,
        providerOverrides: {
          review: {
            convergence: 'converge',
            softLimit: stage === 'triage' ? 1 : 4,
          },
        },
      });
      const root = await queue.enqueue(
        { project: project.id, title: 'Work', prompt: 'Edit', branch: 'topic' },
        by
      );
      await nodes.register({
        id: 'node',
        name: 'box',
        role: 'member',
        version: '1',
      });
      await finish(db, 'saved', { commit: head, commits: 1, pushed: false });
      await reviews.tick();
      if (stage !== 'review') {
        await finish(db, report(head, [finding()]));
        await reviews.tick();
      }
      const [child] = await queue.list({ state: 'queued' });
      assert.equal(child.nodeAffinity, 'node');
      db.clock.advance(200000);
      await nodes.heartbeat('node');
      await reviews.tick();
      const queued = await jobs.get(child.id);
      assert.equal(queued.state, 'queued');
      db.clock.advance(200000);
      await reviews.tick();
      const saved = await jobs.get(root.id);
      const pilot = saved.autopilot;
      assert.equal(pilot?.status, 'stuck');
      assert.match(pilot?.reason ?? '', new RegExp(`${head} on node node`));
      const retired = await jobs.get(child.id);
      assert.equal(retired.state, 'cancelled');
    });
  }
});

it('measures effective approvals per reviewed work item', async t => {
  for (const ship of [false, true]) {
    await t.test(
      ship ? 'triaged approval' : 'pending owner decision',
      async () => {
        await using db = await createTestServices();
        const { root, item } = await startTriage(db, {
          autoShipWhenTriaged: ship,
        });
        const { reviews } = db.services;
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
        const metrics = await reviews.metrics([root.projectId]);
        assert.deepEqual(metrics.blockersPerRound, [1]);
        assert.deepEqual(metrics.roundsToApproval, ship ? [1] : []);
        assert.equal(metrics.approvalRate, Number(ship));
        const hidden = await reviews.metrics([]);
        assert.equal(hidden.approvalRate, null);
      }
    );
  }
});

/** Drop the recorded mode, as a chain started before it was recorded.
 * @param {TestServices} t - Review store
 * @param {string} id - Chain root */
async function forgetMode(t, id) {
  const row = await t.store.get('SELECT review_data FROM jobs WHERE id=?', [
    id,
  ]);
  const { policy, ...data } = JSON.parse(String(row?.review_data));
  await t.store.run('UPDATE jobs SET review_data=? WHERE id=?', [
    JSON.stringify(data),
    id,
  ]);
  return policy;
}

for (const [configured, format] of /** @type {const} */ ([
  [undefined, /vespiary-review/],
  ['strict', /VERDICT: APPROVED/],
])) {
  it(`runs a chain without a recorded mode as configured (${configured ?? 'default'})`, async () => {
    await using t = await createTestServices();
    const root = await setup(t);
    const { reviews, queue, jobs, projects } = t.services;
    const review = configured ? { convergence: configured } : {};
    await projects.update(root.projectId, { providerOverrides: { review } });
    const recorded = await forgetMode(t, root.id);
    assert.equal(recorded, 'strict');
    await reviews.tick();
    const [job] = await queue.list();
    assert.match(job.prompt, format);
    const series = await jobs.get(root.id);
    assert.equal(series.autopilot?.policy, configured ?? 'converge');
  });
}

it("keeps the owner's land choice when an upgrade moves a strict chain to converge", async () => {
  await using t = await createTestServices();
  const { reviews, approvals, jobs, projects, queue } = t.services;
  const mergeQueue = { enabled: true };
  const project = await projects.create({
    name: 'demo',
    sourceKind: 'git',
    source: 'https://example.org/repo',
    defaultBranch: 'main',
    pushBranches: true,
    providerOverrides: {
      mergeQueue,
      review: { maxRounds: 1, convergence: 'strict' },
    },
  });
  const root = await queue.enqueue(
    { project: project.id, branch: 'topic', title: 'work', prompt: 'edit' },
    by
  );
  const mergeSource = digest(project.source);
  await finish(t, 'done', { commit: head, pushed: true, mergeSource });
  await reviews.tick();
  await finish(t, changes, { baseCommit: head, mergeSource });
  await reviews.tick();
  const [request] = await approvals.list({ jobId: root.id });
  assert.equal(request.state, 'pending');
  await projects.update(project.id, {
    providerOverrides: { mergeQueue, review: { maxRounds: 1 } },
  });
  await forgetMode(t, root.id);
  await backfill(t.store);
  const upgraded = await jobs.get(root.id);
  assert.equal(upgraded.autopilot?.policy, 'converge');
  /** @type {ApprovalDecision} */
  const decision = {
    approve: true,
    reviewChoice: 'land',
    roles: ['owner'],
    by: 'human',
    via: 'web',
  };
  await approvals.decide(request.id, decision);
  const decided = await approvals.get(request.id);
  assert.equal(decided.state, 'approved');
});

it('gives the first converge round after strict rounds a full review', async () => {
  await using t = await createTestServices();
  const root = await setup(t, { maxRounds: 3 });
  const { reviews, jobs, projects } = t.services;
  await reviews.tick();
  await finish(t, changes);
  await reviews.tick();
  await finish(t, 'B1 fixed: tests/job.test.mjs', { commit: next });
  await projects.update(root.projectId, {
    providerOverrides: { review: { maxRounds: 3 } },
  });
  await forgetMode(t, root.id);
  await backfill(t.store);
  await reviews.tick();
  await finish(t, report(next, [finding({ class: 'logic' })]), {
    baseCommit: next,
  });
  await reviews.tick();
  const series = await jobs.get(root.id);
  const round = series.autopilot?.history?.at(-1);
  assert.equal(round?.policy, 'converge');
  assert.equal(round?.findings?.[0].rule, 'full-review');
  assert.equal(round?.blockers.length, 1);
});

it('files a new unrelated finding in a later round as a follow-up', async () => {
  await using t = await createTestServices();
  const root = await setup(t, { convergence: 'converge' });
  const { reviews, jobs } = t.services;
  await reviews.tick();
  await finish(t, report(head, [finding()]));
  await reviews.tick();
  await finish(t, 'B1 fixed: tests/save.test.mjs', { commit: next });
  await reviews.tick();
  const unrelated = finding({
    class: 'logic',
    severity: 'critical',
    origin: 'previous-unfixed',
    location: {
      file: 'src/other.mjs',
      symbol: 'load',
      component: 'settings',
      line: 3,
    },
  });
  await finish(t, report(next, [unrelated]), { baseCommit: next });
  await reviews.tick();
  const series = await jobs.get(root.id);
  assert.equal(series.autopilot?.approvedSha, next);
  assert.equal(
    series.autopilot?.history?.at(-1)?.findings?.[0].rule,
    'below-release-bar'
  );
});

it('reads a strict reviewer that was running when an upgrade switched the chain', async () => {
  await using t = await createTestServices();
  const root = await setup(t);
  const { reviews, jobs, projects } = t.services;
  await reviews.tick();
  const running = await jobs.get(root.id);
  assert.equal(running.autopilot?.policy, 'strict');
  await projects.update(root.projectId, { providerOverrides: { review: {} } });
  await backfill(t.store);
  await finish(t, changes);
  await reviews.tick();
  const series = await jobs.get(root.id);
  const round = series.autopilot?.history?.at(-1);
  assert.equal(series.autopilot?.policy, 'converge');
  assert.equal(series.autopilot?.status, 'fixing');
  assert.equal(series.autopilot?.contractFailures, undefined);
  assert.equal(round?.policy, 'strict');
  assert.equal(round?.blockers.length, 1);
});

it('keeps strict on a legacy approved chain that a manual review reopens', async () => {
  await using t = await createTestServices();
  const root = await setup(t);
  const { reviews, jobs, projects, queue } = t.services;
  await reviews.tick();
  await finish(t, approvalReport);
  await reviews.tick();
  await forgetMode(t, root.id);
  await projects.update(root.projectId, { providerOverrides: { review: {} } });
  await backfill(t.store);
  const replacement = await queue.enqueue(
    {
      project: root.projectId,
      kind: 'review',
      title: 'manual',
      prompt: 'inspect',
      parentId: root.id,
    },
    by
  );
  await finish(t, approvalReport);
  await reviews.tick();
  await reviews.tick();
  const series = await jobs.get(root.id);
  assert.equal(series.autopilot?.status, 'approved');
  assert.equal(series.autopilot?.policy, 'strict');
  assert.equal(series.autopilot?.reviewId, replacement.id);
});

for (const stage of ['review', 'triage', 'tie-break']) {
  for (const autoFix of [true, false]) {
    if (stage === 'tie-break' && !autoFix) {
      continue;
    }
    it(`handles stale ${stage} with autoFix ${autoFix}`, async () => {
      await using t = await createTestServices();
      const { reviews, jobs, queue } = t.services;
      let root;
      if (stage === 'triage') {
        ({ root } = await startTriage(t, { autoFix }));
      } else if (stage === 'tie-break') {
        ({ root } = await startTieBreak(t, true));
      } else {
        root = await setup(t, { autoFix });
        await reviews.tick();
      }
      const lease = await queue.lease({ nodeId: 'node' });
      assert.ok(lease);
      await queue.fail(lease.id, lease.leaseToken, {
        retryable: false,
        error: 'blocked: stale base (abc)',
      });
      await reviews.tick();
      const saved = await jobs.get(root.id);
      assert.equal(saved.autopilot?.status, autoFix ? 'fixing' : 'blocked');
      assert.equal(saved.autopilot?.triageId, undefined);
      const queued = await queue.list();
      assert.equal(queued.length, Number(autoFix));
      if (autoFix) {
        assert.equal(queued[0].mode, 'rw');
        await finish(t, 'refreshed', { commit: next });
        await reviews.tick();
        const [review] = await queue.list();
        assert.equal(review.metadata.reviewCommit, next);
      }
    });
  }
}

for (const convergence of /** @type {const} */ (['strict', 'converge'])) {
  for (const unreviewed of /** @type {const} */ (['work', 'fix', 'report'])) {
    it(`starts at the last completed review when the ${unreviewed} before it had none (${convergence})`, async () => {
      await using t = await createTestServices();
      const { reviews, jobs, queue, approvals } = t.services;
      const start = 'd'.repeat(40);
      const root = await setup(t, { convergence }, 'topic', {
        checkout: { commit: head, baseCommit: start },
      });
      await reviews.tick();
      if (unreviewed !== 'work') {
        await finish(
          t,
          convergence === 'strict' ? changes : report(head, [finding()])
        );
        await reviews.tick();
        const checked = unreviewed === 'fix' ? 'B1 fixed: a test' : 'done';
        await finish(t, checked, { commit: next, baseCommit: head });
        await reviews.tick();
      }
      if (unreviewed === 'report') {
        // The owner asks for another fix, so no review sees the first one.
        const [request] = await approvals.list({ jobId: root.id });
        assert.match(request.summary, /Incomplete fix report/);
        await approvals.decide(request.id, {
          approve: true,
          reviewChoice: 'another',
          roles: ['owner'],
          by: 'owner',
          via: 'web',
        });
      } else {
        const lease = await queue.lease({ nodeId: 'node' });
        assert.ok(lease);
        await queue.fail(lease.id, lease.leaseToken, {
          retryable: false,
          error: 'blocked: stale base (abc)',
        });
      }
      await reviews.tick();
      const last = 'c'.repeat(40);
      await finish(t, 'B1 fixed: a test', {
        commit: last,
        baseCommit: 'e'.repeat(40),
      });
      await reviews.tick();
      const [review] = await queue.list();
      const saved = await jobs.get(root.id);
      assert.equal(saved.autopilot?.status, 'reviewing');
      assert.equal(review.metadata.reviewCommit, last);
      const base = unreviewed === 'work' ? start : head;
      assert.equal(review.metadata.reviewBase, base);
      assert.ok(review.prompt.includes(` at ${last} against ${base}.`));
    });
  }
}

/** @param {TestServices} t - Test store
 * @param {string} commit - Current head
 * @param {Finding} issue - Remaining blocker */
async function confirmBlocker(t, commit, issue) {
  await finish(
    t,
    block('vespiary-triage', {
      version: 1,
      head: commit,
      status: 'complete',
      inspected: { ...inspected, sha: commit },
      answers: [
        {
          ...shipAnswer(issue),
          ship: false,
          severity: 'high',
          reachable: 'ordinary single-user flow',
          justification: 'Reproduced on current checkout.',
        },
      ],
    }),
    { baseCommit: commit }
  );
  await t.services.reviews.tick();
}

for (const choice of /** @type {const} */ (['another', 'three'])) {
  it(`honors ${choice} after crossing the convergence soft limit`, async () => {
    await using t = await createTestServices();
    const { jobs, reviews, approvals } = t.services;
    const { root, item } = await startTriage(t);
    const atLimit = await jobs.get(root.id);
    assert.equal(atLimit.autopilot?.status, 'triage');
    await confirmBlocker(t, head, item);
    const grant = choice === 'three' ? 3 : 1;
    for (let index = 0; index <= grant; index++) {
      const commit = String(index + 1).repeat(40);
      const issue = finding({
        location: {
          ...item.location,
          symbol: `site${index}`,
          component: `feature${index}`,
        },
        reproduction: `case ${index}`,
      });
      await finish(t, 'B1 fixed: regression\nChecks: passed', { commit });
      await reviews.tick();
      await finish(t, report(commit, [issue]), { baseCommit: commit });
      await reviews.tick();
      const current = await jobs.get(root.id);
      if (current.autopilot?.status === 'triage') {
        await confirmBlocker(t, commit, issue);
      }
      if (index === 0) {
        const [request] = await approvals.list({ jobId: root.id });
        assert.match(request.summary, /exceeded its soft limit/);
        await approvals.decide(request.id, {
          approve: true,
          reviewChoice: choice,
          roles: ['owner'],
          by: 'owner',
          via: 'web',
        });
        await reviews.tick();
      }
      const saved = await jobs.get(root.id);
      assert.equal(saved.autopilot?.limit, 2 + grant);
      assert.equal(
        saved.autopilot?.status,
        index === grant ? 'needs owner' : 'fixing'
      );
    }
  });
}
it('checks compact and long inspection paths for review and triage', () => {
  const large = Array.from(
    { length: 3000 },
    (_, i) =>
      `src/features/example/module-${String(i).padStart(4, '0')}.test.mjs`
  );
  const long = [`${'a'.repeat(200)}/${'b'.repeat(200)}`];
  const half = Array.from({ length: 1500 }, (_, i) => i);
  for (const stage of ['review', 'triage']) {
    /** @param {string[]} changed - Diff
     * @param {unknown[]} files - Evidence */
    const accepts = (changed, files) => {
      const text = block(`vespiary-${stage}`, {
        version: 1,
        head,
        status: 'complete',
        inspected: { ...inspected, files },
        ...(stage === 'review'
          ? { findings: [] }
          : { answers: [shipAnswer(finding())] }),
      });
      return Boolean(
        stage === 'review'
          ? parseFindings(text, head, changed)
          : parseTriage(text, head, [finding().id], changed)
      );
    };
    assert.ok(accepts(long, long));
    assert.ok(!accepts(large, large.slice(0, 1500)));
    assert.ok(
      accepts(
        large,
        large.map((_, i) => i)
      )
    );
    assert.equal(accepts(large, half), stage === 'triage');
    assert.ok(!accepts(large, half.slice(1)));
    assert.ok(!accepts(large, [...half, 0]));
    assert.ok(!accepts(large, [...half, 3000]));
    assert.ok(!accepts(large, [...half, large[0]]));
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
      const base = commit === changed ? initial : baseCommit;
      assert.match(child.prompt, new RegExp(`against ${base}`));
      assert.equal(child.metadata.reviewBase, base);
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

it('asks for nothing while the review loop goes on by itself', async () => {
  await using t = await createTestServices();
  const { reviews, queue, eventsLog } = t.services;
  await setup(t, { convergence: 'converge' });
  await reviews.tick();
  await finish(t, report(head, [finding()]));
  await reviews.tick();
  for (const retry of [1, 2, 3]) {
    const fix = await queue.lease({ nodeId: 'node' });
    assert.ok(fix);
    await queue.fail(fix.id, fix.leaseToken, {
      error: 'provider crashed',
      retryable: false,
    });
    await reviews.tick();
    const [latest] = await eventsLog.recent({ types: ['alert'], limit: 1 });
    const open = await eventsLog.recent({ alerts: 'open' });
    if (retry < 3) {
      assert.match(String(latest.data.text), /Scheduled retry/);
      assert.equal(latest.data.severity, 'info');
      assert.equal(latest.data.cta, null);
      assert.deepEqual(open, []);
      t.clock.advance(60_000);
      await reviews.tick();
    } else {
      assert.equal(latest.data.status, 'stuck');
      assert.equal(latest.data.cta, 'Review');
      assert.equal(open.length, 1);
    }
  }
});
