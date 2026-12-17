import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { createManualClock } from '#test/clock.mjs';

import {
  baseEmoji,
  intentOf,
  isBareAnswer,
  parseApprovalAnswer,
  parseCommand,
  stripMentions,
} from '../intent.mjs';
import { createRateLimiter } from '../ratelimit.mjs';

describe('intent parsing', () => {
  it('strips leading mentions in their usual forms', () => {
    assert.equal(stripMentions('@15555550100 yes K7Q2'), 'yes K7Q2');
    assert.equal(stripMentions('@Vespiary Bot yes K7Q2'), 'yes K7Q2');
    assert.equal(stripMentions('@Vespiary, no'), 'no');
    assert.equal(stripMentions('hello @bob'), 'hello @bob');
  });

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

  it('takes refs only from the reply itself, the last one first', () => {
    const answer = parseApprovalAnswer('yes k7q2 or AB23');
    assert.equal(answer.intent, 'yes');
    assert.deepEqual(answer.candidates, ['AB23', 'K7Q2']);
  });

  it('ignores words that cannot be refs', () => {
    const answer = parseApprovalAnswer('yes please');
    assert.equal(answer.intent, 'yes');
    assert.deepEqual(answer.candidates, []);
  });

  it('knows a bare answer from a sentence', () => {
    assert.equal(isBareAnswer('yes K7Q2'), true);
    assert.equal(isBareAnswer('@bot no, K7Q2'), true);
    assert.equal(isBareAnswer('no'), false);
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
});
