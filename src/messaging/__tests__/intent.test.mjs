import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { createManualClock } from '#test/clock.mjs';

import {
  baseEmoji,
  intentOf,
  isBareAnswer,
  parseApprovalAnswer,
  parseCommand,
} from '../intent.mjs';
import { createRateLimiter } from '../ratelimit.mjs';

describe('intent parsing', () => {
  it('recognizes English yes and no words only', () => {
    for (const word of ['yes', 'Y', 'ok', 'approve', 'LGTM', 'approved']) {
      assert.equal(intentOf(`${word} K7Q2`), 'yes');
    }
    for (const word of ['no', 'n', 'deny', 'Reject', 'denied']) {
      assert.equal(intentOf(`${word} K7Q2`), 'no');
    }
    for (const text of ['sim', 'não', 'yesterday', 'nothing to add', '']) {
      assert.equal(intentOf(text), null);
    }
  });

  it('takes refs only from the reply itself, in their order', () => {
    const answer = parseApprovalAnswer('yes k7q2 or AB23');
    assert.equal(answer.intent, 'yes');
    assert.deepEqual(answer.candidates, ['K7Q2', 'AB23']);
    assert.equal(answer.bare, false);
  });

  it('ignores words that cannot be refs', () => {
    const answer = parseApprovalAnswer('yes please');
    assert.equal(answer.intent, 'yes');
    assert.deepEqual(answer.candidates, []);
    assert.equal(answer.bare, false);
  });

  it('tells an answer that says nothing else', () => {
    for (const text of [
      'yes',
      ' No. ',
      'ok K7Q2',
      'LGTM: `k7q2`!',
      'approve – K7Q2',
      'deny K7Q2AB',
    ]) {
      assert.equal(parseApprovalAnswer(text).bare, true, text);
    }
    for (const text of [
      'K7Q2',
      'yes maybe',
      'yes K7Q2?',
      'yes K7Q2 AB23',
      'yes K7Q2, but not AB23',
      '> yes K7Q2',
      '"yes K7Q2"',
    ]) {
      assert.equal(parseApprovalAnswer(text).bare, false, text);
    }
  });

  it('takes nothing behind a mention for an answer', () => {
    for (const text of [
      '@Vespiary Bot yes K7Q2',
      "@Bob please don't approve K7Q2",
      "@Bob,don't approve K7Q2",
      '@Bob.never approve K7Q2',
      '@Bob: never, ok K7Q2',
      '@Bob, stop! approve K7Q2',
      '@v_bot @Bob do not approve K7Q2',
      '@everyone nobody may approve K7Q2',
      '@15555550100 do not approve K7Q2',
      '@15555550100never approve K7Q2',
      '@15555550100_never approve K7Q2',
      '@v_botnever approve K7Q2',
      '@Bob yes K7Q2',
      '@Bob approve K7Q2',
      '@15555550100 ok K7Q2',
      '@Bob no K7Q2, too risky',
    ]) {
      assert.deepEqual(
        parseApprovalAnswer(text),
        { intent: null, candidates: ['K7Q2'], bare: false, near: true },
        text
      );
    }
    for (const text of [
      'please approve K7Q2',
      '@Bob one two three four yes K7Q2',
    ]) {
      assert.equal(parseApprovalAnswer(text).near, false, text);
    }
    assert.equal(parseCommand('@Bob /status'), null);
    assert.equal(parseCommand('@15555550100 /status'), null);
  });

  it('reads a long run of marks behind a mention at once', () => {
    const started = performance.now();
    parseApprovalAnswer(`@${','.repeat(40_000)}`);
    parseApprovalAnswer(`@a${', a'.repeat(40_000)}`);
    parseCommand(`@${','.repeat(40_000)}`);
    assert.ok(performance.now() - started < 2000);
  });

  it('knows a bare answer from a sentence', () => {
    assert.equal(isBareAnswer('yes K7Q2'), true);
    assert.equal(isBareAnswer('no, K7Q2'), true);
    assert.equal(isBareAnswer('no'), false);
    assert.equal(isBareAnswer('yes maybe'), false);
    assert.equal(
      isBareAnswer('yes, and also deploy the other thing when you can'),
      false
    );
  });

  it('parses commands with bot suffixes and arguments', () => {
    assert.deepEqual(parseCommand('/status'), {
      name: 'status',
      args: [],
      rest: '',
    });
    assert.deepEqual(parseCommand('/Cancel@VespiaryBot abc123  now'), {
      name: 'cancel',
      args: ['abc123', 'now'],
      rest: 'abc123  now',
    });
    assert.equal(parseCommand('not /a command'), null);
    assert.equal(parseCommand('/'), null);
  });

  it('compares reactions by their base emoji', () => {
    assert.equal(baseEmoji('\u{1F44D}\u{1F3FD}'), '\u{1F44D}');
    assert.equal(baseEmoji('❤️'), '❤');
  });
});

describe('rate limiter', () => {
  it('allows perHour sends in a sliding hour', () => {
    const clock = createManualClock();
    const limiter = createRateLimiter(clock);
    assert.equal(limiter.take('a', 2), true);
    clock.advance(1000);
    assert.equal(limiter.take('a', 2), true);
    assert.equal(limiter.take('a', 2), false);
    assert.equal(limiter.take('b', 2), true);
    assert.equal(limiter.nextSlotAt('a', 2), clock.now() - 1000 + 3_600_000);
    clock.advance(3_600_000 - 999);
    assert.equal(limiter.take('a', 2), true);
    assert.equal(limiter.used('a'), 2);
  });

  it('forgets keys that sent nothing within the hour', () => {
    const clock = createManualClock();
    const limiter = createRateLimiter(clock);
    assert.equal(limiter.used('asked'), 0);
    assert.equal(limiter.take('none', 0), false);
    assert.equal(limiter.size(), 0);
    limiter.take('once', 2);
    clock.advance(1_800_000);
    limiter.take('later', 2);
    clock.advance(1_800_000);
    limiter.take('now', 2);
    // `once` never came back, and is gone all the same.
    assert.equal(limiter.size(), 2);
    assert.equal(limiter.used('later'), 1);
  });
});
