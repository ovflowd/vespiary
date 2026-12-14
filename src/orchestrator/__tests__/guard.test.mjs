import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  JOB_NUDGE_CAP,
  STALE_ALERT_MS,
  STALE_PENDING_MS,
} from '../constants.mjs';
import { evaluateGuard, initialGuardState, markTyped } from '../guard.mjs';
import { HEARTBEAT_TEXT } from '../messages.mjs';

/** @import { GuardAction, GuardState, PendingWork } from '../types.d.ts' */

const MIN = 60_000;
const START = Date.UTC(2026, 0, 1);
const SETTINGS = {
  nudgeAfterIdleSec: 300,
  nudgeCooldownSec: 900,
  restartAfterIdleSec: 2100,
  restartMinIntervalSec: 3600,
  heartbeatAfterMin: [30, 60, 120],
};
/** @type {PendingWork} */
const NOTHING = { requests: [], jobs: [], approvals: [] };
/** @type {PendingWork} */
const REQUEST = {
  requests: [{ id: 'r_1', from: 'Alice', title: 'status?' }],
  jobs: [],
  approvals: [],
};

/**
 * A guard driven by a manual clock, one snapshot per `observe`.
 * @param {Partial<typeof SETTINGS>} [overrides]
 */
function harness(overrides = {}) {
  let now = START;
  let state = initialGuardState(now);
  const settings = { ...SETTINGS, ...overrides };
  return {
    get now() {
      return now;
    },
    get state() {
      return state;
    },
    /** @param {number} ms */
    advance(ms) {
      now += ms;
    },
    /** @param {(state: GuardState) => GuardState} change */
    update(change) {
      state = change(state);
    },
    /**
     * @param
     * {{ busy?: boolean, dialog?: boolean, signature?: string, alive?: boolean, pending?: PendingWork }}
     * [observation]
     */
    observe({
      busy = false,
      dialog = false,
      signature = 'pane-a',
      alive = true,
      pending = NOTHING,
    } = {}) {
      const result = evaluateGuard({
        now,
        state,
        observation: { alive, busy, dialog, signature },
        pending,
        settings,
        dialogAlertMs: 10 * MIN,
      });
      state = result.state;
      return result;
    },
  };
}

/**
 * @param {GuardAction[]} actions
 * @param {GuardAction['type']} type
 */
const ofType = (actions, type) =>
  actions.filter(action => action.type === type);

describe('orchestrator guard policy', () => {
  it('treats a fresh session as active and nudges only after the idle threshold', () => {
    const guard = harness();
    const first = guard.observe({ pending: REQUEST });
    assert.deepEqual(first.actions, []);
    assert.equal(first.status, 'idle');
    guard.advance(4 * MIN);
    const early = guard.observe({ pending: REQUEST });
    assert.deepEqual(early.actions, []);
    guard.advance(MIN);
    const due = guard.observe({ pending: REQUEST });
    const nudges = ofType(due.actions, 'nudge');
    assert.equal(nudges.length, 1);
    assert.match(
      /** @type {{ text: string }} */ (nudges[0]).text,
      /r_1 from Alice/
    );
    assert.equal(due.state.nudgesInRow, 1);
  });

  it('never nudges a busy agent or while a dialog is open', () => {
    const guard = harness();
    guard.observe({ pending: REQUEST });
    for (let step = 0; step < 6; step += 1) {
      guard.advance(10 * MIN);
      const busy = guard.observe({
        busy: true,
        signature: `spin-${step}`,
        pending: REQUEST,
      });
      assert.deepEqual(busy.actions, []);
      assert.equal(busy.status, 'working');
    }
    for (let step = 0; step < 6; step += 1) {
      guard.advance(10 * MIN);
      const dialog = guard.observe({
        dialog: true,
        signature: 'dialog',
        pending: REQUEST,
      });
      assert.equal(ofType(dialog.actions, 'nudge').length, 0);
      assert.equal(ofType(dialog.actions, 'restart').length, 0);
      assert.equal(ofType(dialog.actions, 'heartbeat').length, 0);
    }
  });

  it('reports a dialog open longer than the approval timeout once per dialog', () => {
    const guard = harness();
    guard.observe({ dialog: true, signature: 'dialog-1' });
    guard.advance(9 * MIN);
    assert.equal(
      guard.observe({ dialog: true, signature: 'dialog-1' }).actions.length,
      0
    );
    guard.advance(2 * MIN);
    const alert = guard.observe({ dialog: true, signature: 'dialog-1' });
    assert.equal(ofType(alert.actions, 'alert').length, 1);
    assert.equal(
      /** @type {{ kind: string }} */ (alert.actions[0]).kind,
      'orchestrator.dialog'
    );
    guard.advance(5 * MIN);
    assert.equal(
      guard.observe({ dialog: true, signature: 'dialog-1' }).actions.length,
      0
    );
    guard.advance(MIN);
    guard.observe({ dialog: true, signature: 'dialog-2' });
    guard.advance(11 * MIN);
    const second = guard.observe({ dialog: true, signature: 'dialog-2' });
    assert.equal(
      ofType(second.actions, 'alert').length,
      1,
      'a different dialog alerts again'
    );
  });

  it('respects the nudge cooldown, then restarts after two ignored nudges', () => {
    const guard = harness();
    guard.observe({ pending: REQUEST });
    guard.advance(5 * MIN);
    assert.equal(
      ofType(guard.observe({ pending: REQUEST }).actions, 'nudge').length,
      1
    );
    guard.update(state => markTyped(state, 'pane-a'));
    guard.advance(10 * MIN);
    assert.deepEqual(
      guard.observe({ pending: REQUEST }).actions,
      [],
      'within the 15 min cooldown'
    );
    guard.advance(5 * MIN);
    assert.equal(
      ofType(guard.observe({ pending: REQUEST }).actions, 'nudge').length,
      1
    );
    assert.equal(guard.state.nudgesInRow, 2);
    guard.advance(10 * MIN);
    const below = guard.observe({ pending: REQUEST });
    assert.deepEqual(
      below.actions.map(action => action.type),
      ['alert'],
      'idle 30 min: stale alert, but below the restart threshold'
    );
    guard.advance(5 * MIN);
    const restart = guard.observe({ pending: REQUEST });
    assert.equal(ofType(restart.actions, 'restart').length, 1);
    assert.equal(restart.state.nudgesInRow, 0);
    assert.equal(restart.state.lastRestartAt, guard.now);
  });

  it('does not restart again within the minimum restart interval', () => {
    const guard = harness({ restartAfterIdleSec: 600, nudgeCooldownSec: 60 });
    guard.observe({ pending: REQUEST });
    /** @type {number[]} */
    const restarts = [];
    for (let minute = 1; minute <= 90; minute += 1) {
      guard.advance(MIN);
      const result = guard.observe({ pending: REQUEST });
      if (ofType(result.actions, 'restart').length > 0) {
        restarts.push(minute);
      }
    }
    assert.ok(restarts.length >= 2, `restarted at ${restarts.join(', ')}`);
    for (let index = 1; index < restarts.length; index += 1) {
      assert.ok(
        (restarts[index] ?? 0) - (restarts[index - 1] ?? 0) >= 60,
        'at least an hour between restarts'
      );
    }
  });

  it("counts the agent's own pane changes as activity, but not the change its nudge caused", () => {
    const guard = harness();
    guard.observe({ pending: REQUEST });
    guard.advance(5 * MIN);
    guard.observe({ pending: REQUEST });
    assert.equal(guard.state.nudgesInRow, 1);
    guard.update(state => markTyped(state, null));
    guard.advance(MIN);
    const echo = guard.observe({
      signature: 'pane-with-our-line',
      pending: REQUEST,
    });
    assert.equal(echo.state.nudgesInRow, 1, 'the typed line is not activity');
    assert.equal(echo.idleMs, 6 * MIN);
    guard.advance(MIN);
    const reply = guard.observe({
      signature: 'pane-agent-answered',
      pending: REQUEST,
    });
    assert.equal(reply.state.nudgesInRow, 0);
    assert.equal(reply.idleMs, 0);
  });

  it('nudges about one finished job at most twice, then leaves it alone', () => {
    const guard = harness({
      nudgeCooldownSec: 60,
      restartAfterIdleSec: 86_400,
    });
    /** @type {PendingWork} */
    const job = {
      requests: [],
      jobs: [{ id: 'j_1', state: 'succeeded', title: 'fix' }],
      approvals: [],
    };
    guard.observe({ pending: job });
    let nudges = 0;
    for (let minute = 1; minute <= 30; minute += 1) {
      guard.advance(MIN);
      const result = guard.observe({ pending: job });
      nudges += ofType(result.actions, 'nudge').length;
    }
    assert.equal(nudges, JOB_NUDGE_CAP);
    assert.equal(guard.state.jobNudges.j_1, JOB_NUDGE_CAP);
    guard.observe({ pending: NOTHING });
    assert.deepEqual(
      guard.state.jobNudges,
      {},
      'acknowledged jobs are forgotten'
    );
  });

  it('sends heartbeats with back-off when nothing is pending, and resets the back-off when work appears', () => {
    const guard = harness();
    guard.observe();
    /** @type {number[]} */
    const beats = [];
    for (let minute = 1; minute <= 400; minute += 1) {
      guard.advance(MIN);
      const result = guard.observe();
      if (ofType(result.actions, 'heartbeat').length > 0) {
        beats.push(minute);
      }
    }
    assert.deepEqual(beats.slice(0, 4), [30, 90, 210, 330]);
    const heartbeat = ofType(
      guard.observe({ pending: NOTHING }).actions,
      'heartbeat'
    );
    assert.equal(heartbeat.length, 0);
    guard.observe({ pending: REQUEST });
    assert.equal(guard.state.heartbeatsInRow, 0);
  });

  it('uses the shared heartbeat text and no heartbeat when disabled', () => {
    const guard = harness({ heartbeatAfterMin: [] });
    guard.observe();
    guard.advance(600 * MIN);
    assert.deepEqual(guard.observe().actions, []);
    const enabled = harness();
    enabled.observe();
    enabled.advance(30 * MIN);
    const [action] = enabled.observe().actions;
    assert.deepEqual(action, { type: 'heartbeat', text: HEARTBEAT_TEXT });
  });

  it('marks the orchestrator stale and alerts after half an hour, once per hour', () => {
    const guard = harness({
      nudgeAfterIdleSec: 86_400,
      restartAfterIdleSec: 86_400,
    });
    guard.observe({ pending: REQUEST });
    guard.advance(STALE_PENDING_MS - MIN);
    assert.equal(guard.observe({ pending: REQUEST }).status, 'idle');
    guard.advance(MIN);
    const stale = guard.observe({ pending: REQUEST });
    assert.equal(stale.status, 'stale');
    assert.equal(stale.actions.length, 0);
    guard.advance(STALE_ALERT_MS - STALE_PENDING_MS);
    const alert = guard.observe({ pending: REQUEST });
    assert.equal(ofType(alert.actions, 'alert').length, 1);
    guard.advance(30 * MIN);
    assert.equal(
      ofType(guard.observe({ pending: REQUEST }).actions, 'alert').length,
      0
    );
    guard.advance(30 * MIN);
    assert.equal(
      ofType(guard.observe({ pending: REQUEST }).actions, 'alert').length,
      1
    );
  });

  it('reports a dead session as stopped without actions', () => {
    const guard = harness();
    const result = guard.observe({ alive: false, pending: REQUEST });
    assert.equal(result.status, 'stopped');
    assert.deepEqual(result.actions, []);
    assert.equal(result.state.signature, null);
  });

  it('does not mutate the state it was given', () => {
    const state = initialGuardState(START);
    const frozen = structuredClone(state);
    evaluateGuard({
      now: START + 60 * MIN,
      state,
      observation: { alive: true, busy: false, dialog: false, signature: 'x' },
      pending: {
        requests: [],
        jobs: [{ id: 'j_1', state: 'failed', title: 't' }],
        approvals: [],
      },
      settings: SETTINGS,
      dialogAlertMs: MIN,
    });
    assert.deepEqual(state, frozen);
  });
});
