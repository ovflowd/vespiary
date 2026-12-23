import assert from 'node:assert/strict';
import { it } from 'node:test';

import { waitUntil } from '#test/wait.mjs';

import {
  doctorAction,
  observeDoctor,
  STALE_MS,
  RESPONSE_MS,
} from '../doctor-policy.mjs';
import { workKeys } from '../wake.mjs';
import {
  createHarness,
  DIALOG_PANE,
  DRAFT_PANE,
  READY_PANE,
  SUGGESTION_PANE,
} from './fixtures/fakes.mjs';

const pending = {
  requests: [{ id: 'one', title: 'work' }],
  jobs: [],
  approvals: [],
};

it('does not recover for owner approvals or undelivered answers', async t => {
  const h = await createHarness();
  t.after(() => h.close());
  const { orchestrator, clock, tmux } = h;
  await orchestrator.start();
  await orchestrator.tick();
  t.mock.method(orchestrator.runtime, 'gatherPending', async () => ({
    requests: [],
    jobs: [],
    approvals: [
      { ref: 'A777', state: 'pending', summary: 'Owner only' },
      { ref: 'A888', state: 'approved', summary: 'Behind a draft' },
    ],
  }));
  tmux.state.pane = 'Claude\n\n> draft\n';
  await orchestrator.tick();
  clock.advance(STALE_MS);
  await orchestrator.tick();
  assert.deepEqual(orchestrator.runtime.guard.doctor?.waiting, {});
  assert.deepEqual(tmux.typed, []);
});

it('requires a full stale interval for the same work and resets on status', () => {
  const state = observeDoctor(undefined, pending, null, 0);
  assert.equal(doctorAction(state, STALE_MS - 1, true), 'watch');
  assert.equal(doctorAction(state, STALE_MS, true), 'wake');
  assert.equal(doctorAction(state, STALE_MS, false), 'blocked');
  const updated = observeDoctor(state, pending, STALE_MS, STALE_MS);
  assert.equal(doctorAction(updated, STALE_MS, true), 'watch');
  const empty = observeDoctor(
    state,
    { ...pending, requests: [] },
    null,
    STALE_MS
  );
  assert.equal(doctorAction(empty, STALE_MS, true), 'watch');
});

it('waits after a failed wake, then recovers once and gives up once', () => {
  const state = observeDoctor(undefined, pending, null, 0);
  state.phase = 'wake attempted';
  assert.equal(doctorAction(state, RESPONSE_MS - 1, true), 'hold');
  assert.equal(doctorAction(state, RESPONSE_MS, false), 'blocked');
  assert.equal(doctorAction(state, RESPONSE_MS, true), 'recover');
  state.phase = 'recovery attempted';
  assert.equal(doctorAction(state, RESPONSE_MS, true), 'alert');
  state.phase = 'gave up';
  assert.equal(doctorAction(state, 2 * RESPONSE_MS, true), 'hold');
});

it('preserves drafts but ignores grey suggestions across wake and recovery, then alerts only once', async t => {
  const h = await createHarness();
  t.after(() => h.close());
  const { orchestrator, tmux, clock } = h;
  await orchestrator.start();
  await orchestrator.tick();
  await h.services.requests.post({
    text: 'work',
    source: 'mcp',
    fromLabel: 'worker',
  });
  tmux.state.pane = DRAFT_PANE;
  await orchestrator.tick();
  clock.advance(STALE_MS);
  await orchestrator.tick();
  const blocked = await orchestrator.status();
  assert.equal(blocked.doctor?.blockedReason, 'draft in prompt');
  assert.deepEqual(tmux.typed, []);
  tmux.state.pane = SUGGESTION_PANE;
  await orchestrator.tick();
  const woke = await orchestrator.status();
  assert.equal(woke.doctor?.blocked, false, woke.doctor?.blockedReason);
  assert.equal(woke.doctor?.blockedReason, undefined);
  assert.equal(tmux.typed.length, 2);
  clock.advance(RESPONSE_MS);
  tmux.state.pane = DRAFT_PANE;
  await orchestrator.tick();
  assert.equal(tmux.state.kills, 0);
  tmux.state.pane = SUGGESTION_PANE;
  await orchestrator.tick();
  assert.equal(tmux.state.kills, 1);
  assert.ok(tmux.sessions[1]?.argv.includes('--continue'));
  clock.advance(RESPONSE_MS);
  await orchestrator.tick();
  clock.advance(STALE_MS);
  await orchestrator.tick();
  assert.equal(tmux.state.kills, 1);
  assert.equal(
    h.recorded.filter(
      e => e.type === 'alert' && e.data.kind === 'orchestrator.doctor'
    ).length,
    1
  );
  const match = { kind: 'orchestrator.doctor' };
  const asks = await h.services.eventsLog.hasFreshAlert(match);
  assert.equal(asks, true);
  await h.services.board.set(
    'working again',
    { by: 'orchestrator' },
    { section: 'main' }
  );
  await orchestrator.tick();
  const left = await h.services.eventsLog.hasFreshAlert(match);
  assert.equal(left, false);
});

it('rechecks the composer before killing tmux and resets after a board update', async t => {
  const h = await createHarness();
  t.after(() => h.close());
  const { orchestrator, tmux, clock, services } = h;
  await orchestrator.start();
  await orchestrator.tick();
  await services.requests.post({
    text: 'work',
    source: 'mcp',
    fromLabel: 'worker',
  });
  tmux.state.pane = 'Claude\n\n> draft\n';
  await orchestrator.tick();
  clock.advance(STALE_MS);
  tmux.state.pane = READY_PANE;
  await orchestrator.tick();
  const audit = await services.audit.list({
    action: 'orchestrator.doctor.wake',
  });
  assert.equal(audit[0]?.target, 'main');
  clock.advance(RESPONSE_MS);
  tmux.captures.push(READY_PANE, READY_PANE);
  tmux.state.pane = 'Claude\n\n> still writing\n';
  await orchestrator.tick();
  assert.equal(tmux.state.kills, 0);
  assert.equal(tmux.typed.length, 2);
  const blocked = await orchestrator.status();
  assert.equal(blocked.doctor?.blocked, true);
  assert.equal(blocked.doctor?.blockedReason, 'draft in prompt');
  await services.board.set(
    'checking work',
    { by: 'orchestrator' },
    { section: 'main' }
  );
  await orchestrator.tick();
  const status = await orchestrator.status();
  assert.equal(status.doctor?.phase, 'watching');
  assert.equal(status.doctor?.lastStatusAt, clock.now());
  assert.ok(!Object.hasOwn(status.doctor ?? {}, 'waiting'));
});

const replacements = {
  requests: { ...pending, requests: [{ id: 'two', title: 'next' }] },
  jobs: {
    requests: [],
    jobs: [{ id: 'two', title: 'next', state: 'failed' }],
    approvals: [],
  },
  approvals: {
    requests: [],
    jobs: [],
    approvals: [{ ref: 'A777', state: 'approved', summary: '' }],
  },
};

for (const [kind, next] of Object.entries(replacements)) {
  const both = { ...next, requests: [...pending.requests, ...next.requests] };

  it(`retries fresh work after a draft clears following exhaustion (${kind})`, async t => {
    const h = await createHarness();
    t.after(() => h.close());
    const { orchestrator, tmux, clock } = h;
    const { runtime } = orchestrator;
    await orchestrator.start();
    await orchestrator.tick();
    const episode = observeDoctor(undefined, pending, null, clock.now());
    runtime.guard.doctor = {
      ...episode,
      phase: 'gave up',
      episodeKeys: Object.keys(episode.waiting),
    };
    t.mock.method(runtime, 'gatherPending', async () => both);
    tmux.state.pane = 'Claude\n\n> draft\n';
    await orchestrator.tick();
    assert.deepEqual(tmux.typed, []);
    tmux.state.pane = READY_PANE;
    await orchestrator.tick();
    assert.equal(tmux.typed.length, 2);
    assert.deepEqual(Object.keys(runtime.guard.deliveredAt), workKeys(next));
    clock.advance(STALE_MS);
    await orchestrator.tick();
    assert.equal(tmux.typed.length, 2);
  });

  it(`restores a legacy guard without exhausting later arrivals (${kind})`, () => {
    const minute = 60_000;
    const legacy = observeDoctor(undefined, pending, null, 0);
    legacy.phase = 'gave up';
    legacy.since = 25 * minute;
    Object.assign(
      legacy.waiting,
      observeDoctor(undefined, next, null, 26 * minute).waiting
    );
    delete legacy.episodeKeys;

    const restored = observeDoctor(legacy, next, null, 27 * minute);
    assert.equal(doctorAction(restored, 40 * minute, true), 'watch');
    assert.equal(doctorAction(restored, 41 * minute, false), 'blocked');
    assert.equal(doctorAction(restored, 41 * minute, true), 'wake');
  });

  it(`resets escalation when the original work disappears (${kind})`, () => {
    const minute = 60_000;
    const state = observeDoctor(undefined, pending, null, 0);
    const wake = observeDoctor(state, pending, null, STALE_MS);
    wake.phase = 'wake attempted';
    wake.since = STALE_MS;
    const joined = observeDoctor(wake, both, null, 19 * minute);
    assert.equal(doctorAction(joined, 20 * minute, true), 'recover');
    joined.phase = 'recovery attempted';
    joined.since = 20 * minute;
    const remaining = observeDoctor(joined, next, null, 21 * minute);
    assert.equal(doctorAction(remaining, 25 * minute, true), 'watch');
    assert.equal(doctorAction(remaining, 34 * minute, true), 'wake');
  });
}

it('leaves the wake to the doctor when a stale dialog closes', async t => {
  const h = await createHarness();
  t.after(() => h.close());
  const { orchestrator, clock, tmux } = h;
  await orchestrator.start();
  await orchestrator.tick();
  t.mock.method(orchestrator.runtime, 'gatherPending', async () => pending);
  tmux.state.pane = DIALOG_PANE;
  await orchestrator.tick();
  clock.advance(STALE_MS);
  tmux.state.pane = READY_PANE;
  await orchestrator.tick();
  await orchestrator.tick();
  assert.equal(tmux.typed.length, 2);
  assert.equal(orchestrator.runtime.guard.doctor?.phase, 'wake attempted');
});

it('reports the dialog deferring the warning after recovery', async t => {
  const h = await createHarness();
  t.after(() => h.close());
  const { orchestrator, clock, tmux } = h;
  await orchestrator.start();
  await orchestrator.tick();
  const { runtime } = orchestrator;
  t.mock.method(runtime, 'gatherPending', async () => pending);
  runtime.guard.doctor = {
    ...observeDoctor(undefined, pending, null, clock.now()),
    phase: 'recovery attempted',
    episodeKeys: workKeys(pending),
  };
  clock.advance(RESPONSE_MS);
  tmux.state.pane = DIALOG_PANE;
  await orchestrator.tick();
  const status = await orchestrator.status();
  assert.equal(status.doctor?.blockedReason, 'dialog or selection open');
  assert.equal(status.doctor?.phase, 'recovery attempted');
});

it('announces a decided approval once when the doctor wakes the session', async t => {
  const h = await createHarness();
  t.after(() => h.close());
  const { orchestrator, clock, tmux, services } = h;
  const { runtime } = orchestrator;
  await orchestrator.start();
  await orchestrator.tick();
  await services.requests.post({
    text: 'work',
    source: 'mcp',
    fromLabel: 'worker',
  });
  runtime.decidedApprovals.set('A777', {
    ref: 'A777',
    state: 'approved',
    summary: 'Merge',
  });
  tmux.state.pane = DRAFT_PANE;
  await orchestrator.tick();
  clock.advance(STALE_MS);
  tmux.state.pane = READY_PANE;
  await orchestrator.tick();
  assert.equal(runtime.guard.doctor?.phase, 'wake attempted');
  assert.match(String(tmux.typed[0]), /approvals decided: A777 approved/);
  const left = await runtime.gatherPending();
  assert.equal(left.requests.length, 1);
  assert.deepEqual(left.approvals, []);
});

it('ends an exhausted episode when the session turns headless', async t => {
  const h = await createHarness();
  t.after(() => h.close());
  const { orchestrator, clock, services } = h;
  const { runtime } = orchestrator;
  await orchestrator.start();
  await orchestrator.tick();
  t.mock.method(runtime, 'gatherPending', async () => pending);
  runtime.guard.doctor = {
    ...observeDoctor(undefined, pending, null, clock.now()),
    phase: 'gave up',
    episodeKeys: workKeys(pending),
  };
  await services.settings.update('orchestrator', { mode: 'headless' });
  await orchestrator.restart({ by: 'admin' });
  await waitUntil(
    async () => {
      const { state } = await orchestrator.status();
      return state === 'idle';
    },
    { what: 'the first turn to end' }
  );
  for (let i = 0; i < 2; i++) {
    clock.advance(STALE_MS);
    await orchestrator.tick();
  }
  await waitUntil(() => h.provider.turns.length > 1, {
    what: 'a turn for the waiting work',
  });
});
