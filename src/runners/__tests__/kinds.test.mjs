import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { runnersSchema } from '#config/sections/runners.mjs';

import {
  endingText,
  endsLiveWork,
  kindSummary,
  liveSlots,
  refuseSecret,
  requireKindEnabled,
  RUNNER_KINDS,
  runnerKind,
} from '../kinds.mjs';

/**
 * A pool of a kind in a state.
 *
 * @param {string} kind - The kind
 * @param {string} [state] - Its state
 * @returns {any} The pool
 */
const poolOf = (kind, state = 'running') => ({ kind, status: { state } });

/**
 * Slots in these states, numbered from 1.
 *
 * @param {string[]} states - Their states
 * @returns {{ n: number, status: { state: string } }[]} The slots
 */
const slotsIn = states =>
  states.map((state, i) => ({ n: i + 1, status: { state } }));

const OFF = runnersSchema.parse({});
const ON = runnersSchema.parse({ codex: { enabled: true } });

describe('runner kinds', () => {
  it('end live work with a stop, and for Codex with a drain, a restart or a failed start', () => {
    for (const kind of ['claude', 'github']) {
      assert.equal(endsLiveWork(poolOf(kind), 'stop'), true);
      assert.equal(endsLiveWork(poolOf(kind), 'drain'), false);
      assert.equal(endsLiveWork(poolOf(kind), 'restart'), false);
      assert.equal(endsLiveWork(poolOf(kind, 'failed'), 'start'), false);
    }

    assert.equal(endsLiveWork(poolOf('codex'), 'drain'), true);
    assert.equal(endsLiveWork(poolOf('codex'), 'restart'), true);
    assert.equal(endsLiveWork(poolOf('codex'), 'start'), false);
    assert.equal(endsLiveWork(poolOf('codex', 'failed'), 'start'), true);
  });

  it('count a running Codex instance as live work, and an idle slot nowhere', () => {
    const slots = slotsIn(['busy', 'running', 'idle', 'degraded']);

    assert.equal(liveSlots('claude', slots), 1);
    assert.equal(liveSlots('github', slots), 1);
    assert.equal(liveSlots('codex', slots), 3);
    assert.equal(liveSlots('codex', slots, { slot: 3 }), 0);
    assert.equal(liveSlots('codex', slots, { above: 2 }), 1);
  });

  it('say what ending live work does in their own words', () => {
    assert.match(endingText(runnerKind('claude'), 2), /^ends 2 live session/);
    assert.match(
      endingText(runnerKind('github'), 1),
      /cancels 1 running workflow job/
    );
    assert.match(
      endingText(runnerKind('codex'), 3),
      /Codex turns of 3 running instance/
    );
  });

  it('refuse a secret only where the kind signs in on its own', () => {
    assert.throws(
      () => refuseSecret(runnerKind('codex'), 'x'),
      /codex pools take no secret: sign each instance in/
    );
    refuseSecret(runnerKind('codex'), undefined);
    refuseSecret(runnerKind('claude'), 'x');
    refuseSecret(runnerKind('github'), 'x');
  });

  it('keep Codex off until the setting turns it on', () => {
    assert.throws(
      () => requireKindEnabled(runnerKind('codex'), OFF, 'cannot add'),
      /cannot add: Codex runners are experimental and off/
    );
    requireKindEnabled(runnerKind('codex'), ON, 'cannot add');
    requireKindEnabled(runnerKind('claude'), OFF, 'cannot add');
  });

  it('list everything a client needs to act on a pool without its id', () => {
    for (const kind of Object.values(RUNNER_KINDS)) {
      const summary = kindSummary(kind, OFF);

      assert.deepEqual(
        Object.keys(summary).toSorted(),
        [
          'enabled',
          'ending',
          'endingActions',
          'experimental',
          'id',
          'liveStates',
          'mcp',
          'minVersion',
          'removal',
          'restartForOptions',
          'restartLabel',
          'satellites',
          'secret',
          'shape',
          'shrinkResets',
          'title',
          'unit',
          'work',
        ],
        kind.id
      );
      assert.ok(
        kind.endingActions.includes('stop'),
        `${kind.id}: a stop ends work`
      );
      assert.match(kind.ending, /\{n\}/, `${kind.id}: the count goes in`);
      assert.equal(summary.enabled, kind.id !== 'codex');
      assert.equal(
        summary.satellites,
        kind.id === 'github',
        `${kind.id}: only the primary can drive it on a satellite`
      );
    }
  });
});
