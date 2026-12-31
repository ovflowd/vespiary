/** @import { Project, Job } from '#services/models.d.ts' */
/** @import { QueueService, AuditService } from '#services/types.d.ts' */
/** @import { QueueEvidence } from './types.d.ts' */
/** @import { Lane } from '../types.d.ts' */
/** @import { TxOptions } from '#store/types.d.ts' */

import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { it } from 'node:test';

import {
  inspectBranch,
  verifyCreation,
  PushSecurityError,
} from '#executor/push.mjs';
import { addOwner, createTestServices } from '#test/services.mjs';

import { control, controls } from '../control.mjs';
import { nextEntry } from '../merge.mjs';
import { processProject, tick } from '../processor.mjs';
import { recordPublication, watchLandings } from '../publications.mjs';
import { readLane, saveLane } from '../state.mjs';
import { repository } from './merge-repo.mjs';
import { completeQueuedJob, createQueueProject } from './queue-fixture.mjs';

/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { TestServices } from '#test/types.d.ts' */

/** Start the reviewed job and run both sides of its baseline check.
 * @param {TestServices} t - Scenario services
 * @param {string} scenario - Remote or worker outcome
 * @returns {Promise<{ t: TestServices; scenario: string; ctx: ModuleContext; p: Project; source: string; run: (...args: string[]) => Promise<string>; head: string; base: string; moved: string; queue: QueueService; input: { project: string; title: string; prompt: string; }; id: string; finish: (resultSummary: string, metadata: QueueEvidence) => Promise<Job>; lane: Lane; pending: Lane; }>}
 */
const prepareReview = async (t, scenario) => {
  const ctx = /** @type {ModuleContext} */ (
    /** @type {unknown} */ ({
      ...t,
      isLeader: () => true,
      verifyLeader: async () => {
        if (scenario === 'lease') {
          await run('push', source, `${moved}:refs/heads/main`);
        } else if (scenario === 'source-tip') {
          await run('branch', '-f', 'topic', moved);
        }
        return true;
      },
      log: console,
    })
  );
  await addOwner(t, 'owner');
  const { source, run, head, base, moved } = await repository(t.paths.home);
  const { queue } = t.services;
  const p = await createQueueProject(t.services, source, {
    land: {
      enabled: true,
      queueFixOnFailure: ['land', 'uncertain'].includes(scenario),
      requireSignature: false,
      checks: [['npm', 'test']],
      gateRepairAttempts: 0,
    },
  });
  const input = { project: p.id, title: 'work', prompt: 'test' };
  const job = await queue.enqueue(input, { by: 'test' });
  const id = job.id;
  const finish = completeQueuedJob(queue, source);
  await finish('Done', {
    commit: head,
    mergeBranch: 'topic',
    baseCommit: base,
    pushed: true,
  });
  await t.services.reviews.tick();
  const [review] = await queue.list();
  assert.equal(review.baseRef, head);
  const report = {
    version: 1,
    head,
    status: 'complete',
    inspected: {
      sha: head,
      files: ['file.txt'],
      checks: [{ command: 'git diff', result: 'clean' }],
    },
    findings: [],
  };
  await finish(
    `Review complete.\n\n\`\`\`vespiary-review\n${JSON.stringify(report)}\n\`\`\``,
    { baseCommit: head, reviewFiles: ['file.txt'] }
  );
  await t.services.reviews.tick();
  await tick(ctx);
  const lane = await readLane(ctx, p);
  assert.equal(lane.entries[0]?.state, 'checking', lane.entries[0]?.reason);
  assert.equal(lane.entries[0].integration, undefined);
  await finish('', {
    baseCommit: head,
    mergeReport: [`1-${(scenario === 'failure' ? 'b' : 'a').repeat(64)}`],
  });
  await tick(ctx);
  await finish('', {
    baseCommit: base,
    mergeReport: [`1-${'a'.repeat(64)}`],
  });
  await tick(ctx);
  const pending = await readLane(ctx, p);

  return {
    t,
    scenario,
    ctx,
    p,
    source,
    run,
    head,
    base,
    moved,
    queue,
    input,
    id,
    finish,
    lane,
    pending,
  };
};

/** Exercise approval restrictions and queue a dependent behind the candidate.
 * @param {Awaited<ReturnType<typeof prepareReview>>} review - Reviewed candidate
 * @returns {Promise<Job>}
 */
const approveAndDepend = async ({
  ctx,
  pending,
  id,
  head,
  base,
  queue,
  input,
  finish,
  moved,
}) => {
  assert.equal(pending.entries[0].state, 'needs decision');
  const approve = {
    action: /** @type {const} */ ('approve'),
    id,
    candidate: head,
    expected: base,
  };
  await assert.rejects(control(ctx, approve, 'agent', false));
  await assert.rejects(
    control(ctx, { ...approve, candidate: base }, 'person:owner', true)
  );
  await assert.rejects(control(ctx, approve, 'test', true));
  await assert.rejects(
    control(ctx, { ...approve, expected: head }, 'person:owner', true)
  );
  await control(ctx, approve, 'person:owner', true);
  await tick(ctx);
  const dependent = await queue.enqueue(input, { by: 'test' });
  await finish('Done', { commit: moved, baseCommit: base, pushed: true });
  await queue.enqueue(
    { ...input, parentId: dependent.id, kind: 'review', mode: 'ro' },
    { by: 'test' }
  );
  await finish('APPROVED', { baseCommit: moved });
  await control(
    ctx,
    { action: 'add', id: dependent.id, depends: [id] },
    'test',
    false
  );
  return dependent;
};

/** Simulate concurrent changes to the remote.
 * @param {Awaited<ReturnType<typeof prepareReview>>} review - Candidate and repository
 * @param {boolean} unreadable - Fail reads after the push */
const changeRemote = async (
  { scenario, t, ctx, run, moved, head },
  unreadable
) => {
  const move = scenario === 'move';
  if (scenario === 'delete') {
    await run('branch', '-D', 'topic');
  }
  if (scenario === 'rewrite') {
    await run('branch', '-f', 'topic', moved);
  }
  if (scenario === 'diverge') {
    await run('branch', '-f', 'main', moved);
  }
  if (unreadable || ['exit1', 'exit255', 'refused'].includes(scenario)) {
    const bin = join(t.paths.home, 'bin');
    await mkdir(bin);
    ctx.env = { ...process.env, PATH: `${bin}:${process.env.PATH}` };
    await writeFile(
      join(bin, 'git'),
      `#!/bin/sh
PATH=\${PATH#*:}
if [ "$1" = push ]; then
  ${scenario === 'refused' ? 'exit 1' : 'git "$@" || exit 99'}
  touch attempted
  exit ${scenario === 'exit255' ? 255 : 1}
fi
${unreadable ? 'if [ -f attempted ]; then exit 128; fi' : ''}
exec git "$@"
`,
      { mode: 0o700 }
    );
  }
  if (['move', 'postmove', 'unknown', 'exit255'].includes(scenario)) {
    const tree = await run('rev-parse', `${head}^{tree}`);
    let next = moved;
    if (scenario === 'unknown') {
      next = await run('commit-tree', tree, '-m', 'unrelated');
    }
    if (scenario === 'exit255') {
      next = await run('commit-tree', tree, '-p', head, '-m', 'later');
    }
    await writeFile(
      join(
        t.paths.home,
        'remote.git',
        'hooks',
        move ? 'pre-receive' : 'post-receive'
      ),
      `#!/bin/sh
echo ${next} >refs/heads/main
`,
      { mode: 0o700 }
    );
  }
};
/** Install the simulated failures and run competing processors.
 * @param {Awaited<ReturnType<typeof prepareReview>>} review - Approved candidate
 * @param {Awaited<ReturnType<typeof approveAndDepend>>} dependent - Next job
 * @returns {Promise<{ review: { t: TestServices; scenario: string; ctx: ModuleContext; p: Project; source: string; run: (...args: string[]) => Promise<string>; head: string; base: string; moved: string; queue: QueueService; input: { project: string; title: string; prompt: string; }; id: string; finish: (resultSummary: string, metadata: QueueEvidence) => Promise<Job>; lane: Lane; pending: Lane; }; dependent: Job; audit: AuditService; kv: { set: (namespace: string, key: string, value: unknown, options?: { encrypt?: boolean; }) => Promise<void>; compareAndSet: (namespace: string, key: string, expected: unknown, value: unknown) => Promise<boolean>; get: (namespace: string, key: string, options?: { lock?: boolean; } | undefined) => Promise<any>; delete: (namespace: string, key: string) => Promise<boolean>; keys: (namespace: string) => Promise<string[]>; prune: (namespace: string, before: number) => Promise<number>; clear: (namespace: string) => Promise<number>; transaction: <T>(fn: () => Promise<T>, options?: TxOptions) => Promise<T>; }; record: (entry: { actor: string; actorPersonId?: string | null; via: string; action: string; target?: string | null; data?: unknown; }) => Promise<string>; set: (namespace: string, key: string, value: unknown, options?: { encrypt?: boolean; }) => Promise<void>; unreadable: boolean; cleanupState: string; final: Lane; }>}
 */
const attemptLanding = async (review, dependent) => {
  const { t, scenario, ctx, p } = review;
  const { audit, kv } = t.services;
  const record = audit.record;
  if (scenario === 'land') {
    audit.record = async entry => {
      await record(entry);
      throw new Error('audit unavailable');
    };
  }
  const set = kv.set;
  if (scenario === 'uncertain') {
    kv.set = async (...args) => {
      if (args[0] === 'merge.audit') {
        throw new Error('write failed');
      }
      await set(...args);
    };
  }
  const unreadable = ['unreadable', 'cleanup'].includes(scenario);
  let cleanupState = '';
  if (['cleanup', 'exit1'].includes(scenario)) {
    const get = kv.get;
    kv.get = async (...args) => {
      if (args[0] === 'git.minted') {
        const saved = await readLane(ctx, p);
        cleanupState = saved.entries[0].state;
        throw new Error('cleanup unavailable');
      }
      return get(...args);
    };
  }
  await changeRemote(review, unreadable);
  await Promise.all([
    processProject(ctx, p, 'main'),
    processProject(ctx, p, 'main'),
  ]);
  const final = await readLane(ctx, p);

  return {
    review,
    dependent,
    audit,
    kv,
    record,
    set,
    unreadable,
    cleanupState,
    final,
  };
};

/** An interrupted push may already have landed on the remote.
 * @param {Awaited<ReturnType<typeof prepareReview>>} review - Blocked candidate */
const verifyBlocked = async ({ ctx, id, p }) => {
  for (const owner of [false, true]) {
    const actor = owner ? 'owner' : 'agent';
    for (const action of /** @type {const} */ ([
      'remove',
      'retry',
      'priority',
      'up',
      'down',
      'add',
      'fix',
      'approve',
    ])) {
      await assert.rejects(
        control(ctx, { action, id }, actor, owner),
        /needs reconciliation/
      );
    }
  }
  await assert.rejects(
    control(ctx, { action: 'resume', id: p.id }, 'owner', true),
    /needs reconciliation/
  );
};

/** Check deletion or a lost push acknowledgement.
 * @param {Awaited<ReturnType<typeof attemptLanding>>} attempt - Push and stored state */
const verifyTerminal = async ({
  review: { scenario, run, head },
  audit,
  cleanupState,
  final,
}) => {
  if (scenario === 'exit1') {
    assert.equal(cleanupState, 'landed');
    const reason = 'landed (read-back), git exit 1';
    assert.equal(final.entries[0].state, 'landed', final.entries[0].reason);
    assert.equal(final.entries[0].reason, reason);
    const events = await audit.list({ action: 'merge.landed' });
    assert.equal(events[0].data.reason, reason);
    const revision = await run('rev-parse', 'main');
    assert.equal(revision, head);
    return;
  }
  assert.equal(final.entries[0].state, 'retired');
  const retired = await audit.list({ action: 'merge.retired' });
  assert.equal(retired.length, 1);
};

/** Confirm a later commit on the target still contains the candidate.
 * @param {Awaited<ReturnType<typeof attemptLanding>>} attempt - Push and stored state
 * @param {Parameters<typeof control>[1]} decision - Proposed reconciliation */
const verifyDescendant = async ({ review, final, audit }, decision) => {
  const { scenario, ctx, id, run, source, head, p, moved, base } = review;
  const descendant = controls.parse({
    ...decision,
    outcome: 'landed-descendant',
  });
  const inspect = controls.parse({
    action: 'inspect',
    id,
    candidate: head,
  });
  if (scenario === 'refused') {
    const before = await control(ctx, inspect, 'operator', true);
    assert.equal(before?.tip, base);
    assert.equal(before.outcome, 'not-landed');
    await assert.rejects(
      control(ctx, descendant, 'operator', true),
      /contradicts/
    );
    // The interrupted push reaches the server after the worker paused.
    await run('push', source, `${head}:refs/heads/main`);
  }
  const exact = await control(ctx, inspect, 'operator', true);
  assert.equal(exact?.outcome, 'landed');
  await assert.rejects(
    control(ctx, descendant, 'operator', true),
    /contradicts/
  );
  const tree = await run('rev-parse', `${head}^{tree}`);
  const later = await run('commit-tree', tree, '-p', head, '-m', 'later');
  await run('push', source, `${later}:refs/heads/main`);
  await assert.rejects(control(ctx, inspect, 'agent', false), /Owner/);
  await assert.rejects(control(ctx, descendant, 'agent', false), /Owner/);
  const preview = await control(ctx, inspect, 'operator', true);
  assert.equal(preview?.tip, later);
  assert.equal(preview.outcome, 'landed-descendant');
  assert.match(preview.explanation, /recorded base/);
  const inspected = await readLane(ctx, p);
  assert.deepEqual(inspected, final);

  await verifyRecordedBase();
  /** Reject stale evidence before accepting the descendant. */
  async function verifyRecordedBase() {
    if (scenario === 'refused') {
      const invalid = structuredClone(final);
      invalid.entries[0].state = 'needs verification';
      await saveLane(ctx, final, invalid);
      await assert.rejects(
        control(ctx, descendant, 'operator', true),
        /Cannot confirm/
      );
      const wrongBase = structuredClone(final);
      wrongBase.entries[0].base = moved;
      await saveLane(ctx, invalid, wrongBase);
      await assert.rejects(
        control(ctx, descendant, 'operator', true),
        /recorded base/
      );
      await saveLane(ctx, wrongBase, final);
    }
  }
  await assert.rejects(control(ctx, decision, 'operator', true), /contradicts/);
  await assert.rejects(
    control(ctx, { ...decision, outcome: 'not-landed' }, 'operator', true),
    /contradicts/
  );
  await control(ctx, descendant, 'operator', true);
  const resolved = await readLane(ctx, p);
  assert.equal(resolved.entries[0].state, 'landed');
  assert.equal(resolved.entries[0].candidate, head);
  assert.equal(resolved.entries[0].observedBase, later);
  await assert.rejects(
    control(ctx, descendant, 'operator', true),
    /ambiguous landing/
  );
  await assert.rejects(control(ctx, { action: 'retry', id }, 'operator', true));
  await assert.rejects(control(ctx, { action: 'add', id }, 'operator', true));
  const events = await audit.list({ action: 'merge.landed' });
  assert.equal(events.length, 1);
  assert.equal(events[0].actor, 'operator');
  assert.equal(events[0].data.outcome, 'landed-descendant');
  assert.equal(events[0].data.observedBase, later);
  assert.equal(events[0].data.old, base);
  assert.equal(events[0].data.new, head);
  assert.equal(events[0].data.approver, 'person:owner');
};

/** Check recovery against the actual remote history.
 * @param {Awaited<ReturnType<typeof attemptLanding>>} attempt - Push and stored state */
const verifyOutcome = async attempt => {
  const { review, dependent, audit, kv, set, final } = attempt;
  const { scenario, ctx, id, run, head, p, t, base } = review;
  if (scenario === 'source-tip') {
    assert.equal(final.entries[0].state, 'failed');
    assert.match(String(final.entries[0].reason), /Reviewed branch moved/);
    const tip = await run('rev-parse', 'main');
    assert.equal(tip, base);
    return;
  }
  kv.set = set;
  assert.equal(final.entries[0].state, 'unknown: verify');
  assert.equal(final.paused, true);
  await tick(ctx);
  const unchanged = await readLane(ctx, p);
  assert.deepEqual(unchanged, final);
  assert.equal(final.entries[0].fix, undefined);
  const decision = {
    action: /** @type {const} */ ('reconcile'),
    id,
    candidate: head,
    outcome: /** @type {const} */ ('landed'),
  };
  await assert.rejects(control(ctx, decision, 'agent', false));
  if (scenario === 'unknown') {
    const legacy = structuredClone(final);
    legacy.entries[0].state = 'needs verification';
    const updates = t.eventsOf('merge.updated').length;
    await saveLane(ctx, final, legacy);
    assert.equal(t.eventsOf('merge.updated').length, updates + 1);
    await verifyBlocked(review);
    const tip = await run('rev-parse', 'main');
    await assert.rejects(control(ctx, decision, 'owner', true), /contradicts/);
    await control(ctx, { ...decision, outcome: 'not-landed' }, 'owner', true);
    const events = await audit.list({ action: 'merge.not-landed' });
    assert.equal(events[0].data.observedBase, tip);
    assert.equal(events[0].data.new, head);
    assert.equal(events[0].data.reconciledBy, 'owner');
  } else {
    await verifyDescendant(attempt, decision);
  }
  await control(ctx, { action: 'resume', id: p.id }, 'owner', true);
  const recovered = await readLane(ctx, p);
  assert.equal(
    nextEntry(recovered)?.id,
    scenario === 'unknown' ? id : dependent.id
  );
  if (scenario !== 'unknown') {
    await tick(ctx);
    const advanced = await readLane(ctx, p);
    const next = advanced.entries.find(e => e.id === dependent.id);
    const tip = await run('rev-parse', 'main');
    assert.equal(tip, recovered.entries[0].observedBase);
    assert.equal(next?.state, 'rebasing');
    assert.equal(next.base, tip);
  }
};

/** Verify diagnostics and persistence across a second tick.
 * @param {Awaited<ReturnType<typeof attemptLanding>>} attempt - Push and stored state
 * @param {number} status - Expected exit status */
const verifyPause = async (attempt, status) => {
  const { review, unreadable, cleanupState, final } = attempt;
  const { scenario, ctx, id, run, head, p, t, base } = review;
  if (scenario === 'cleanup') {
    assert.equal(cleanupState, 'unknown: verify');
  }
  assert.equal(
    final.entries[0].state,
    'unknown: verify',
    final.entries[0].reason
  );
  assert.equal(final.paused, true);
  const alerts = await t.services.eventsLog.list({ types: ['alert'] });
  const alert = alerts.find(row =>
    String(row.data.text).includes(`${id} unknown: verify`)
  );
  assert.ok(alert);
  const tip = await run('rev-parse', 'main');
  const observed = unreadable ? 'unreadable' : tip;
  assert.ok(
    String(alert.data.text).includes(
      `observed base ${observed}, candidate ${head}, old base ${base}, git exit ${status}`
    ),
    String(alert.data.text)
  );
  await tick(ctx);
  const paused = await readLane(ctx, p);
  assert.deepEqual(paused, final);
  if (scenario === 'refused') {
    await verifyOutcome(attempt);
  }
  if (scenario === 'unreadable') {
    assert.equal(tip, head);
    await verifyBlocked(review);
    await tick(ctx);
    const blocked = await readLane(ctx, p);
    assert.deepEqual(blocked, final);
    await control(
      ctx,
      { action: 'reconcile', id, candidate: head, outcome: 'landed' },
      'owner',
      true
    );
    const reconciled = await readLane(ctx, p);
    assert.equal(reconciled.entries[0].state, 'landed');
  }
};

/** Verify the observed outcome before allowing the queue to move on.
 * @param {Awaited<ReturnType<typeof attemptLanding>>} attempt - Push and stored state */
const verifyLanding = async attempt => {
  const { review, dependent, audit, kv, record, final } = attempt;
  const { scenario, run, head, moved, base, lane, t, ctx, p } = review;
  const status = new Map([
    ['unreadable', 1],
    ['cleanup', 1],
    ['refused', 1],
    ['move', 1],
    ['postmove', 0],
    ['exit255', 255],
  ]).get(scenario);
  if (['delete', 'rewrite', 'exit1'].includes(scenario)) {
    await verifyTerminal(attempt);
    return;
  }
  if (status !== undefined) {
    await verifyPause(attempt, status);
    return;
  }
  if (['unknown', 'uncertain', 'source-tip'].includes(scenario)) {
    await verifyOutcome(attempt);
    return;
  }
  assert.equal(
    final.entries[0].state,
    scenario === 'land' ? 'landed' : 'waiting',
    final.entries[0].reason
  );
  const sha = await run('rev-parse', 'main');
  if (scenario === 'land') {
    assert.equal(sha, head);
    assert.equal(final.entries[0].fix, undefined);
    assert.equal(nextEntry(final)?.id, dependent.id);
    audit.record = record;
    const pendingAudits = await kv.keys('merge.audit');
    assert.equal(pendingAudits.length, 1);
    await tick(ctx);
    await tick(ctx);
    const delivered = await audit.list({ action: 'merge.landed' });
    assert.equal(delivered.length, 1);
    const drained = await kv.keys('merge.audit');
    assert.deepEqual(drained, []);
    return;
  }
  assert.equal(sha, ['diverge', 'lease'].includes(scenario) ? moved : base);
  assert.equal(final.entries[0].approved, undefined);
  t.clock.advance(60000);
  await tick(ctx);
  const retried = await readLane(ctx, p);
  assert.equal(retried.entries[0].state, 'rebasing');
  assert.notEqual(retried.entries[0].integration, lane.entries[0].integration);
};

for (const scenario of [
  'exit1',
  'exit255',
  'refused',
  'unreadable',
  'cleanup',
  'postmove',
  'move',
  'lease',
  'land',
  'delete',
  'rewrite',
  'source-tip',
  'failure',
  'diverge',
  'unknown',
  'uncertain',
]) {
  /** Run one isolated repository through its complete landing scenario. */
  const verifyScenario = async () => {
    await using t = await createTestServices();

    const review = await prepareReview(t, scenario);
    const { ctx, p, pending, id } = review;
    if (scenario === 'failure') {
      assert.equal(pending.entries[0].state, 'failed');
      await control(ctx, { action: 'remove', id }, 'agent', false);
      await assert.rejects(
        control(ctx, { action: 'retry', id }, 'owner', true)
      );
      const removed = await readLane(ctx, p);
      assert.equal(removed.entries[0].state, 'removed');
      return;
    }

    const dependent = await approveAndDepend(review);
    const attempt = await attemptLanding(review, dependent);
    await verifyLanding(attempt);
  };
  it(`gates a real fast-forward: ${scenario}`, verifyScenario);
}

for (const publisher of ['queue', 'foreign', 'queue then foreign']) {
  it(`checks a ${publisher} fast-forward between branch creation reads`, async () => {
    await using t = await createTestServices();
    const review = await prepareReview(t, 'concurrent');
    const { ctx, p, source, run, base, head, moved } = review;
    await approveAndDepend(review);
    const ref = 'refs/heads/vespiary/j_concurrent';
    let reads = 0;
    const before = await inspectBranch(
      {
        url: source,
        ref,
        branchRules: [],
        landings: watchLandings(t.services.kv, p.id, p),
        context: {
          run: args => {
            reads++;
            return run(...args);
          },
        },
      },
      { env: {} },
      []
    );
    assert.ok(typeof before !== 'string');
    await run('push', source, `${moved}:${ref}`);
    let tip = head;
    if (publisher !== 'foreign') {
      await processProject(ctx, p, 'main');
      const lane = await readLane(ctx, p);
      assert.equal(lane.entries[0].state, 'landed', lane.entries[0].reason);
      if (publisher === 'queue') {
        await verifyCreation(before, moved, true);
        assert.equal(reads, 3);
        return;
      }
      const tree = await run('rev-parse', `${head}^{tree}`);
      tip = await run('commit-tree', tree, '-p', head, '-m', 'foreign');
    }
    // Even the approved candidate and correct ancestry prove no publication.
    await run('push', source, `${tip}:refs/heads/main`);
    await assert.rejects(verifyCreation(before, moved, true), error => {
      assert.ok(error instanceof PushSecurityError);
      assert.ok(error.message.includes(`refs/heads/main (${base} -> ${tip})`));
      return true;
    });
    assert.equal(reads, 2);
  });
}

it('requires a continuous chain of fresh publications on the same base', async () => {
  await using t = await createTestServices();
  const { ctx, p, source, run, base, head, moved } = await prepareReview(
    t,
    'concurrent'
  );
  const tree = await run('rev-parse', `${head}^{tree}`);
  const tip = await run('commit-tree', tree, '-p', head, '-m', 'second');
  const options = {
    cwd: join(t.paths.home, 'remote.git'),
    env: { PATH: process.env.PATH ?? '' },
  };
  const open = watchLandings(t.services.kv, p.id, p);
  assert.ok(open);
  const prove = await open();
  const successive = await open();
  const reject = await open();
  const first = { source, base: 'main', expected: base, head, confirmed: true };
  await recordPublication(ctx, p.id, first, options);
  const later = await open();
  await recordPublication(
    ctx,
    p.id,
    { ...first, expected: head, head: tip },
    options
  );
  const change = { ref: 'refs/heads/main', old: base, tip };
  const chain = await prove([change]);
  assert.equal(chain, true);
  const one = await successive([{ ...change, tip: head }]);
  const two = await successive([{ ...change, old: head }]);
  assert.ok(one && two);
  // The competing commit descends from the original base, not the new tip.
  await recordPublication(
    ctx,
    p.id,
    { ...first, expected: tip, head: moved },
    options
  );
  const rejected = await Promise.all([
    later([change]),
    reject([{ ...change, old: moved }]),
    reject([{ ...change, tip: moved }]),
    reject([change, { ...change, ref: 'refs/heads/stable' }]),
  ]);
  assert.deepEqual(rejected, [false, false, false, false]);
});
