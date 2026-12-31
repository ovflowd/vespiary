import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  cooldownUntil,
  describeReset,
  MODEL_REJECTION,
  parseResetsAt,
  SHORT_RATE_LIMIT_PATTERN,
  USAGE_LIMIT_FALLBACK_MS,
  usageLimitOf,
} from '../limits.mjs';

const HOUR = 60 * 60_000;
const NOW = Date.UTC(2026, 11, 17, 10, 0);

it('recognizes model rejection diagnostics at the start of a line', () => {
  assert.match("model 'foo' not found", MODEL_REJECTION);
  assert.match('invalid model: foo', MODEL_REJECTION);
  assert.match('output\nError: model_not_found', MODEL_REJECTION);
  assert.doesNotMatch('expected unknown model message', MODEL_REJECTION);
});

describe('usage-limit resets', () => {
  it('reads a date and a time in the zone the notice names', () => {
    assert.equal(
      parseResetsAt('resets Dec 19, 12am (UTC)', NOW),
      Date.UTC(2026, 11, 19, 0, 0)
    );
    assert.equal(
      parseResetsAt('resets Dec 19, 9:30pm (Europe/Berlin)', NOW),
      Date.UTC(2026, 11, 19, 20, 30)
    );
  });

  it('reads a time without a date as the next such time', () => {
    assert.equal(
      parseResetsAt('5-hour limit reached ∙ resets 3pm (UTC)', NOW),
      Date.UTC(2026, 11, 17, 15, 0)
    );
    assert.equal(
      parseResetsAt('resets 3pm (UTC)', Date.UTC(2026, 11, 17, 16, 0)),
      Date.UTC(2026, 11, 18, 15, 0)
    );
    assert.equal(
      parseResetsAt('try again at 15:05', NOW, 'UTC'),
      Date.UTC(2026, 11, 17, 15, 5)
    );
  });

  it('does not put a reset that just passed off to the next day', () => {
    const reset = Date.UTC(2026, 11, 17, 15, 0);
    assert.equal(parseResetsAt('resets 3pm (UTC)', reset + 60_000), reset);
    const late = Date.UTC(2026, 11, 17, 23, 50);
    assert.equal(
      parseResetsAt('resets 11:50pm (UTC)', late + 20 * 60_000),
      late
    );
    assert.equal(
      cooldownUntil({ text: 'x', resetsAt: reset }, reset + 60_000),
      reset + 60_000 + USAGE_LIMIT_FALLBACK_MS
    );
  });

  it('reads the process zone when the notice names none', () => {
    assert.equal(
      parseResetsAt('resets 3pm', NOW, 'America/New_York'),
      Date.UTC(2026, 11, 17, 20, 0)
    );
  });

  it('rolls a date already well past over to next year', () => {
    assert.equal(
      parseResetsAt('resets Jan 2, 1am (UTC)', Date.UTC(2026, 11, 31, 12)),
      Date.UTC(2027, 0, 2, 1, 0)
    );
  });

  it('reads the year Codex gives with a date', () => {
    for (const [text, reset] of /** @type {const} */ ([
      [
        "You've hit your usage limit. Upgrade to Pro or try again at Dec 24th, 2026 9:15 AM.",
        Date.UTC(2026, 11, 24, 9, 15),
      ],
      ['Try again at Jan 1st, 2027 12:05 AM.', Date.UTC(2027, 0, 1, 0, 5)],
    ])) {
      assert.equal(parseResetsAt(text, NOW, 'UTC'), reset);
    }
  });

  it('reads a relative reset and an epoch', () => {
    assert.equal(
      parseResetsAt(
        "You've hit your usage limit. Try again in 2 days 3 hours 5 minutes.",
        NOW
      ),
      NOW + 51 * HOUR + 5 * 60_000
    );
    assert.equal(
      parseResetsAt('Claude AI usage limit reached|1766102400', NOW),
      1_766_102_400_000
    );
  });

  it('gives null when there is no reset or it cannot be read', () => {
    assert.equal(parseResetsAt("You've hit your weekly limit", NOW), null);
    assert.equal(parseResetsAt('resets 25pm (UTC)', NOW), null);
    assert.equal(parseResetsAt('resets 3pm (Mars/Olympus)', NOW), null);
  });
});

describe('usage limits and rate limits', () => {
  it('tells a usage limit from a short rate limit', () => {
    for (const short of [
      'HTTP 429 Too Many Requests',
      'API Error: overloaded_error',
      'rate limit exceeded, retry later',
    ]) {
      assert.equal(usageLimitOf(short, NOW), null, short);
      assert.match(short, SHORT_RATE_LIMIT_PATTERN);
    }

    const limit = usageLimitOf(
      "exit code 1: You've hit your weekly limit · resets Dec 19, 12am (UTC)\nmore",
      NOW
    );
    assert.deepEqual(limit, {
      text: "exit code 1: You've hit your weekly limit · resets Dec 19, 12am (UTC)",
      resetsAt: Date.UTC(2026, 11, 19),
    });
    for (const quota of [
      'Error: insufficient_quota',
      'Error 429: your team has either used all available credits or reached its monthly spending limit.',
    ]) {
      assert.equal(usageLimitOf(quota, NOW)?.resetsAt, null, quota);
    }
  });

  it('cools an account down to the reset, or an hour without one', () => {
    assert.equal(
      cooldownUntil({ text: 'x', resetsAt: NOW + 5 * HOUR }, NOW),
      NOW + 5 * HOUR
    );
    assert.equal(
      cooldownUntil({ text: 'x', resetsAt: null }, NOW),
      NOW + USAGE_LIMIT_FALLBACK_MS
    );
    assert.equal(
      cooldownUntil({ text: 'x', resetsAt: NOW - HOUR }, NOW),
      NOW + USAGE_LIMIT_FALLBACK_MS
    );
  });

  it('keeps no reset more than eight days away', () => {
    const latest = NOW + 8 * 24 * HOUR;
    for (const notice of [
      'usage limit reached, try again in 900000 days',
      `usage limit reached, try again in ${'9'.repeat(400)} days`,
      'Claude AI usage limit reached|9999999999999',
      'usage limit reached, resets Dec 19, 2999, 12am (UTC)',
    ]) {
      assert.equal(usageLimitOf(notice, NOW)?.resetsAt, latest, notice);
    }
    assert.equal(
      cooldownUntil({ text: 'x', resetsAt: NOW + 900 * 24 * HOUR }, NOW),
      latest
    );
  });

  it('describes a reset in UTC', () => {
    assert.equal(describeReset(Date.UTC(2026, 11, 19)), '2026-12-19 00:00 UTC');
    assert.equal(describeReset(null), 'at an unknown time');
  });
});
