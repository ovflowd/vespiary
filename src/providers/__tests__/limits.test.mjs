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

  it('reads a relative reset and an epoch', () => {
    assert.equal(
      parseResetsAt(
        "You've hit your usage limit. Try again in 2 days 3 hours 5 minutes.",
        NOW
      ),
      NOW + 51 * HOUR + 5 * 60_000
    );
    assert.equal(
      parseResetsAt('Claude AI usage limit reached|1797638400', NOW),
      1_797_638_400_000
    );
  });

  it('bounds relative, stale and invalid resets before cooldown', () => {
    assert.equal(parseResetsAt('Try again in 100000000 days', NOW), null);
    assert.equal(
      parseResetsAt('Claude AI usage limit reached|1766102400', NOW),
      null
    );
    assert.equal(
      cooldownUntil({ resetsAt: Number.MAX_SAFE_INTEGER, text: '' }, NOW),
      NOW + USAGE_LIMIT_FALLBACK_MS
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
    assert.equal(
      usageLimitOf('Error: insufficient_quota', NOW)?.resetsAt,
      null
    );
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

  it('describes a reset in UTC', () => {
    assert.equal(describeReset(Date.UTC(2026, 11, 19)), '2026-12-19 00:00 UTC');
    assert.equal(describeReset(null), 'at an unknown time');
  });
});
