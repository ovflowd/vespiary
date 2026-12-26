import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { JOB_NUDGE_CAP, STALE_PENDING_MS } from '../constants.mjs';
import {
  evaluateGuard,
  holdsWakes,
  initialGuardState,
  markTyped,
  usageLimitedOf,
} from '../guard.mjs';
import { HEARTBEAT_TEXT } from '../messages.mjs';

/** @import { SetupScreen, UsageLimit } from '#providers/types.d.ts' */
/**
 * @import {
 * GuardAction,
 * GuardResult,
 * GuardState,
 * PendingWork,
 * } from '../types.d.ts'
 */

const MIN = 60_000;
const START = Date.UTC(2026, 0, 1);
const SETTINGS = {
  nudgeAfterIdleSec: 300,
  nudgeCooldownSec: 900,
  restartAfterIdleSec: 2100,
  restartMinIntervalSec: 3600,
  heartbeatAfterMin: [30, 60, 120],
  usageLimitAlert: true,
};
/** @type {PendingWork} */
const NOTHING = { requests: [], jobs: [], approvals: [] };
/** @type {PendingWork} */
const REQUEST = {
  requests: [
    { id: 'r_0000000000000000000001', from: 'Alice', title: 'status?' },
  ],
  jobs: [],
  approvals: [],
};

/**
 * A guard driven by a manual clock, one snapshot per `observe`.
 * @param {Partial<typeof SETTINGS>} [overrides]
 * @returns {{ readonly now: number;
 * readonly state: GuardState;
 * advance(ms: number): void;
 * update(change: (state: GuardState) => GuardState): void;
 * observe({ ready, busy, dialog, signature, alive, pending, limited, activity,
 * screen, accountReady, }?: { ready?: boolean;
 * busy?: boolean;
 * dialog?: boolean;
 * signature?: string;
 * alive?: boolean;
 * pending?: PendingWork;
 * limited?: UsageLimit | null;
 * activity?: boolean;
 * screen?: SetupScreen | null;
 * accountReady?: boolean;
 * }): GuardResult;
 * }}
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
     * {{ ready?:boolean, busy?: boolean, dialog?: boolean, signature?: string, alive?: boolean, pending?: PendingWork, limited?: UsageLimit | null, activity?: boolean, screen?: SetupScreen | null, accountReady?: boolean }}
     * [observation]
     * @returns {GuardResult}
     */
    observe({
      ready = false,
      busy = false,
      dialog = false,
      signature = 'pane-a',
      alive = true,
      pending = NOTHING,
      limited = null,
      activity = false,
      screen = null,
      accountReady = false,
    } = {}) {
      const result = evaluateGuard({
        now,
        state,
        observation: {
          ready,
          alive,
          busy,
          dialog,
          signature,
          limited,
          activity,
          screen,
          accountReady,
        },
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
 * @returns {GuardAction[]}
 */
const ofType = (actions, type) =>
  actions.filter(action => action.type === type);

/**
 * @param {GuardAction[]} actions
 * @param {string} kind
 * @returns {GuardAction[]}
 */
const alertsOf = (actions, kind) =>
  actions.filter(action => action.type === 'alert' && action.kind === kind);

describe('orchestrator guard policy', () => {
  it('batches a stream of arrivals without spending an old job allowance', () => {
    const guard = harness();
    const pending = {
      ...NOTHING,
      requests: [...REQUEST.requests],
      jobs: [
        { id: 'j_0000000000000000000001', state: 'failed', title: 'build' },
      ],
    };
    let count = 0;
    for (let tick = 0; tick < 20; tick++) {
      const result = guard.observe({ ready: true, pending });
      count += ofType(result.actions, 'nudge').length;
      guard.advance(5000);
      pending.requests.push({
        id: `r_${String(tick + 2).padStart(22, '0')}`,
        title: 'new',
      });
    }
    assert.equal(count, 2);
    assert.deepEqual(Object.values(guard.state.jobNudges), [1]);
    assert.equal(Object.keys(guard.state.deliveredAt).length, 7);
  });

  it('does not restart for two fresh arrivals ten seconds apart', () => {
    const guard = harness({ restartAfterIdleSec: 1 });
    guard.advance(MIN);
    guard.observe({ ready: true, pending: REQUEST });
    guard.advance(10000);
    const pending = {
      ...REQUEST,
      jobs: [
        { id: 'j_0000000000000000000001', state: 'failed', title: 'build' },
      ],
    };
    // Isolate restart accounting even if the burst limit permits a second delivery.
    guard.update(state => ({ ...state, lastBatchAt: null }));
    const second = guard.observe({ ready: true, pending });
    assert.equal(ofType(second.actions, 'nudge').length, 1);
    guard.advance(10000);
    assert.deepEqual(
      ofType(guard.observe({ ready: true, pending }).actions, 'restart'),
      []
    );
    assert.equal(guard.state.nudgesInRow, 0);
  });

  it('starts the idle alert clock again on confirmed activity', () => {
    const guard = harness();
    guard.observe({ pending: REQUEST });
    guard.advance(STALE_PENDING_MS);
    assert.deepEqual(
      guard.observe({ pending: REQUEST, activity: true }).actions,
      []
    );
  });

  it('treats a fresh session as active and nudges only after the idle threshold', () => {
    const guard = harness();
    const first = guard.observe({ pending: REQUEST });
    assert.deepEqual(first.actions, []);
    assert.equal(first.status, 'idle');
    guard.advance(4 * MIN);
    const early = guard.observe({ pending: REQUEST });
    assert.equal(alertsOf(early.actions, 'orchestrator.stale').length, 1);
    assert.equal(early.state.wakeReason, 'idle threshold');
    guard.advance(MIN);
    const due = guard.observe({ pending: REQUEST });
    const nudges = ofType(due.actions, 'nudge');
    assert.equal(nudges.length, 1);
    assert.match(
      /** @type {{ text: string }} */ (nudges[0]).text,
      /r_0000000000000000000001/
    );
    assert.equal(due.state.nudgesInRow, 0);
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
      ofType(guard.observe({ pending: REQUEST }).actions, 'nudge'),
      [],
      'within the 15 min cooldown'
    );
    guard.advance(5 * MIN);
    assert.equal(
      ofType(guard.observe({ pending: REQUEST }).actions, 'nudge').length,
      1
    );
    assert.equal(guard.state.nudgesInRow, 1);
    guard.advance(10 * MIN);
    const below = guard.observe({ pending: REQUEST });
    assert.deepEqual(
      below.actions.map(action => action.type),
      [],
      'below the restart threshold and already alerted'
    );
    guard.advance(5 * MIN);
    const restart = guard.observe({ pending: REQUEST });
    assert.equal(ofType(restart.actions, 'restart').length, 1);
    assert.equal(restart.state.nudgesInRow, 0);
    assert.equal(restart.state.lastRestartAt, guard.now);
  });

  it('waits a full idle response interval after the latest clean nudge', () => {
    const guard = harness({ restartAfterIdleSec: 1, nudgeCooldownSec: 60 });
    for (let minute = 0; minute <= 10; minute++) {
      const result = guard.observe({ ready: true, pending: REQUEST });
      assert.deepEqual(ofType(result.actions, 'restart'), []);
      guard.advance(MIN);
    }
    assert.ok(guard.state.nudgesInRow >= 2);
    guard.observe({ busy: true, pending: REQUEST });
    guard.advance(6 * MIN);
    const next = guard.observe({ ready: true, pending: REQUEST });
    assert.deepEqual(ofType(next.actions, 'restart'), []);
    assert.equal(next.state.nudgesInRow, 0);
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
    assert.equal(guard.state.awaitingSince, guard.now);
    guard.update(state => markTyped(state, null));
    guard.advance(MIN);
    const echo = guard.observe({
      signature: 'pane-with-our-line',
      pending: REQUEST,
    });
    assert.equal(
      echo.state.awaitingSince,
      guard.now - MIN,
      'the typed line is not activity'
    );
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

  it('never treats owner-only approvals as ignored work', () => {
    const guard = harness({ heartbeatAfterMin: [] });
    const pending = {
      ...NOTHING,
      approvals: [{ ref: 'A777', state: 'pending', summary: 'Owner only' }],
    };
    guard.observe({ pending, ready: true });
    guard.advance(60 * MIN);
    const result = guard.observe({ pending, ready: true });
    assert.equal(result.status, 'idle');
    assert.deepEqual(result.actions, []);
    assert.deepEqual(result.state.waitingSince, {});
    guard.observe({ pending: { ...pending, requests: REQUEST.requests } });
    guard.advance(STALE_PENDING_MS);
    assert.equal(guard.observe({ pending: REQUEST }).status, 'stale');
  });

  it('times an actionable answer only after its wake', () => {
    const guard = harness();
    const pending = {
      ...NOTHING,
      approvals: [{ ref: 'A777', state: 'approved', summary: 'Proceed' }],
    };
    guard.observe({ pending, dialog: true });
    guard.advance(STALE_PENDING_MS);
    const wake = guard.observe({ pending, ready: true });
    assert.equal(wake.status, 'idle');
    assert.equal(ofType(wake.actions, 'nudge').length, 1);
    guard.observe({ pending });
    guard.advance(STALE_PENDING_MS);
    const stale = guard.observe({ pending });
    assert.equal(stale.status, 'stale');
    assert.equal(alertsOf(stale.actions, 'orchestrator.stale').length, 1);
  });

  it('marks the orchestrator stale and alerts after three minutes, once per hour', () => {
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
    assert.equal(ofType(stale.actions, 'alert').length, 1);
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

  describe('on a usage limit', () => {
    const RESET = START + 5 * 60 * MIN;
    /** @type {UsageLimit} */
    const WEEKLY = {
      text: "You've hit your weekly limit · resets 5am (UTC)",
      resetsAt: RESET,
    };

    it('neither nudges, heartbeats, restarts nor reports stale work while limited', () => {
      const guard = harness();
      /** @type {GuardAction[]} */
      const seen = [];
      for (let step = 0; step < 4 * 30; step += 1) {
        const result = guard.observe({ pending: REQUEST, limited: WEEKLY });
        seen.push(...result.actions);
        assert.notEqual(result.status, 'stale');
        guard.advance(2 * MIN);
      }

      assert.equal(guard.now < RESET, true);
      assert.deepEqual(ofType(seen, 'nudge'), []);
      assert.deepEqual(ofType(seen, 'heartbeat'), []);
      assert.deepEqual(ofType(seen, 'restart'), []);
      assert.deepEqual(alertsOf(seen, 'orchestrator.stale'), []);
      assert.deepEqual(usageLimitedOf(guard.state.usageLimit), {
        ...WEEKLY,
        since: START,
      });
    });

    it('raises exactly one alert per episode, to everyone', () => {
      const guard = harness();
      /** @type {GuardAction[]} */
      const seen = [];
      for (let step = 0; step < 50; step += 1) {
        seen.push(...guard.observe({ limited: WEEKLY }).actions);
        // The notice scrolling away or a moment busy does not end it.
        guard.advance(MIN);
        seen.push(...guard.observe({ signature: `p-${step}` }).actions);
        guard.advance(MIN);
        seen.push(...guard.observe({ busy: true, signature: 'b' }).actions);
        guard.advance(MIN);
      }

      const alerts = alertsOf(seen, 'orchestrator.usage_limited');
      assert.equal(alerts.length, 1);
      assert.deepEqual(alerts[0], {
        type: 'alert',
        kind: 'orchestrator.usage_limited',
        details: { resetsAt: WEEKLY.resetsAt },
        level: 'warn',
        broadcast: true,
        text:
          'The orchestrator is paused: its provider\'s usage limit was reached ("You\'ve hit your weekly limit · resets 5am (UTC)"). ' +
          'It resets 2026-01-01 05:00 UTC. Running jobs keep going, and messages are saved for when it resumes.',
      });
      assert.deepEqual(alertsOf(seen, 'orchestrator.usage_restored'), []);
    });

    it('raises no alert with usageLimitAlert off, but still pauses', () => {
      const guard = harness({ usageLimitAlert: false });
      const first = guard.observe({ pending: REQUEST, limited: WEEKLY });
      assert.deepEqual(first.actions, []);
      guard.advance(60 * MIN);
      const later = guard.observe({ pending: REQUEST, limited: WEEKLY });
      assert.deepEqual(later.actions, []);
    });

    it('does not start an episode while busy', () => {
      const guard = harness();
      const busy = guard.observe({ busy: true, limited: WEEKLY });
      assert.equal(busy.state.usageLimit, null);
    });

    it('says when it is back, busy twice in a row or spending tokens', () => {
      const guard = harness();
      guard.observe({ limited: WEEKLY });
      guard.advance(200 * MIN);
      const once = guard.observe({ busy: true, signature: 'b-1' });
      assert.deepEqual(
        alertsOf(once.actions, 'orchestrator.usage_restored'),
        []
      );
      guard.advance(MIN);
      const twice = guard.observe({ busy: true, signature: 'b-2' });
      assert.deepEqual(alertsOf(twice.actions, 'orchestrator.usage_restored'), [
        {
          type: 'alert',
          kind: 'orchestrator.usage_restored',
          level: 'info',
          broadcast: true,
          text: 'The orchestrator is working again after a 3 h 21 min pause on its usage limit.',
        },
      ]);
      assert.equal(twice.state.usageLimit, null);

      const tokens = harness();
      tokens.observe({ limited: WEEKLY });
      tokens.advance(30 * MIN);
      const back = tokens.observe({ activity: true, pending: REQUEST });
      assert.equal(
        alertsOf(back.actions, 'orchestrator.usage_restored').length,
        1
      );
      assert.match(
        /** @type {{ text: string }} */ (back.actions[0]).text,
        /after a 30 min pause/
      );
      assert.deepEqual(ofType(back.actions, 'nudge'), []);
      assert.deepEqual(ofType(back.actions, 'restart'), []);

      tokens.advance(MIN);
      const again = tokens.observe({ limited: WEEKLY });
      assert.equal(
        alertsOf(again.actions, 'orchestrator.usage_limited').length,
        1
      );
    });

    it('nudges after the reset, then hourly while it is still refused', () => {
      const guard = harness();
      guard.observe({ limited: WEEKLY, pending: REQUEST });
      guard.advance(RESET - START - MIN);
      assert.deepEqual(
        ofType(guard.observe({ limited: WEEKLY }).actions, 'nudge'),
        []
      );
      assert.equal(holdsWakes(guard.state.usageLimit, guard.now), true);
      guard.advance(MIN);
      const due = guard.observe({ limited: WEEKLY, pending: REQUEST });
      const nudges = ofType(due.actions, 'nudge');
      assert.equal(nudges.length, 1);
      assert.match(
        /** @type {{ text: string }} */ (nudges[0]).text,
        /usage limit should have reset.*1 open request/
      );
      assert.equal(holdsWakes(guard.state.usageLimit, guard.now), false);

      assert.equal(guard.state.usageLimit?.retriedFor, null);
      assert.ok(guard.state.usageLimit);
      guard.state.usageLimit.retriedFor = RESET;

      for (let step = 0; step < 6; step += 1) {
        guard.advance(10 * MIN);
        const after = guard.observe({
          limited: WEEKLY,
          pending: REQUEST,
          signature: `n-${step}`,
        });
        assert.deepEqual(ofType(after.actions, 'nudge'), []);
        assert.deepEqual(ofType(after.actions, 'restart'), []);
      }
      guard.advance(10 * MIN);
      const again = guard.observe({ limited: WEEKLY });
      assert.equal(ofType(again.actions, 'nudge').length, 1);

      // A newer notice with a later reset gets its own retry.
      const later = { ...WEEKLY, resetsAt: guard.now + 60 * MIN };
      guard.observe({ limited: later });
      guard.advance(60 * MIN);
      assert.equal(
        ofType(guard.observe({ limited: later }).actions, 'nudge').length,
        1
      );
    });

    it('retries an hour after a notice without a reset, never into a dialog', () => {
      const guard = harness();
      const noReset = { text: 'usage limit reached', resetsAt: null };
      guard.observe({ limited: noReset });
      guard.advance(60 * MIN);
      assert.deepEqual(
        ofType(
          guard.observe({ limited: noReset, dialog: true, signature: 'd' })
            .actions,
          'nudge'
        ),
        []
      );
      assert.deepEqual(
        ofType(guard.observe({ limited: null }).actions, 'nudge'),
        []
      );
      assert.equal(
        ofType(guard.observe({ limited: noReset }).actions, 'nudge').length,
        1
      );
    });
  });

  describe('sign-in and first-run screens', () => {
    it('reports needs_login with one alert and never wakes or restarts', () => {
      const guard = harness();
      const first = guard.observe({ screen: 'login', pending: REQUEST });
      assert.equal(first.status, 'needs_login');
      const [alert] = alertsOf(first.actions, 'orchestrator.needs_login');
      assert.equal(alert?.type === 'alert' && alert.broadcast, true);
      assert.match(
        alert?.type === 'alert' ? alert.text : '',
        /vespiary accounts add/
      );

      for (let tick = 0; tick < 12; tick += 1) {
        guard.advance(10 * MIN);
        const result = guard.observe({ screen: 'login', pending: REQUEST });
        assert.equal(result.status, 'needs_login');
        assert.deepEqual(result.actions, []);
      }
    });

    it('alerts again when setup follows sign-in, and wakes only after it', () => {
      const guard = harness();
      guard.observe({ screen: 'login' });
      guard.advance(MIN);
      const setup = guard.observe({ screen: 'setup', signature: 'theme' });
      assert.equal(setup.status, 'needs_setup');
      assert.equal(
        alertsOf(setup.actions, 'orchestrator.needs_setup').length,
        1
      );

      guard.advance(60 * MIN);
      const ready = guard.observe({ signature: 'ready', pending: REQUEST });
      assert.equal(ready.status, 'idle');
      assert.equal(ready.idleMs, 0);
      assert.equal(guard.state.screen, null);
      assert.deepEqual(ready.actions, []);
      guard.advance(6 * MIN);
      assert.equal(
        ofType(
          guard.observe({ signature: 'ready', pending: REQUEST }).actions,
          'nudge'
        ).length,
        1
      );
    });

    it('restarts for a ready login at most once every 5 minutes', () => {
      const guard = harness();
      const restartsAfter = (/** @type {number} */ ms) => {
        guard.advance(ms);
        const result = guard.observe({ screen: 'login', accountReady: true });
        return ofType(result.actions, 'restart').length;
      };
      assert.equal(restartsAfter(0), 1);
      assert.equal(restartsAfter(10_000), 0);
      assert.equal(restartsAfter(4 * MIN), 0);
      assert.equal(restartsAfter(MIN), 1);
    });

    it('does not alert again for the same screen within the cooldown', () => {
      const guard = harness();
      guard.observe({ screen: 'setup' });
      guard.observe({ signature: 'ready' });
      guard.advance(MIN);
      const again = guard.observe({ screen: 'setup', signature: 'trust' });
      assert.equal(again.status, 'needs_setup');
      assert.deepEqual(again.actions, []);
    });

    it('forgets the screen when the session dies', () => {
      const guard = harness();
      guard.observe({ screen: 'login' });
      assert.equal(guard.observe({ alive: false }).state.screen, null);
    });
  });
});
