import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { deleteAt, getAt, setAt } from '#core/value-path.mjs';

import { intArg } from '../arguments.mjs';
import { formatTime, humanTimes } from '../format.mjs';
import { coerceValue, schemaAt } from '../schema-values.mjs';
import { formatPath, parsePath, resolvePath } from '../settings-path.mjs';
import {
  parseBoolean,
  parseDurationSec,
  parseProviderSpec,
} from '../values.mjs';

it('rejects unsafe integer arguments and duration totals', () => {
  const parse = intArg();
  const huge = '9'.repeat(400);
  for (const value of ['9007199254740992', huge]) {
    assert.throws(() => parse(value), /safe integer/);
  }
  for (const value of ['9007199254740992', '9007199254740991m', huge]) {
    assert.throws(() => parseDurationSec(value), /safe integer/);
  }
});

describe('parseProviderSpec', () => {
  it('splits provider and model at the first colon', () => {
    assert.deepEqual(parseProviderSpec('claude'), {
      provider: 'claude',
      model: null,
    });
    assert.deepEqual(parseProviderSpec('claude:opus'), {
      provider: 'claude',
      model: 'opus',
    });
    assert.deepEqual(
      parseProviderSpec('opencode:anthropic/claude-sonnet-4:thinking'),
      {
        provider: 'opencode',
        model: 'anthropic/claude-sonnet-4:thinking',
      }
    );
    assert.deepEqual(parseProviderSpec('codex:'), {
      provider: 'codex',
      model: null,
    });
  });

  it('rejects unknown providers', () => {
    assert.throws(
      () => parseProviderSpec('gemini:pro'),
      /unknown provider gemini/
    );
  });
});

describe('parseBoolean', () => {
  it('accepts the usual spellings', () => {
    for (const value of ['true', 'on', 'YES', '1', 'enabled']) {
      assert.equal(parseBoolean(value), true);
    }
    for (const value of ['false', 'off', 'no', '0', 'Disable']) {
      assert.equal(parseBoolean(value), false);
    }
    assert.throws(() => parseBoolean('maybe'), /expected a boolean/);
  });
});

describe('settings paths', () => {
  it('parses keys, numeric segments and brackets', () => {
    assert.deepEqual(parsePath('swarm.maxJobs'), ['swarm', 'maxJobs']);
    assert.deepEqual(parsePath('messaging.channels[0].enabled'), [
      'messaging',
      'channels',
      0,
      'enabled',
    ]);
    assert.deepEqual(parsePath('messaging.channels.1.group'), [
      'messaging',
      'channels',
      1,
      'group',
    ]);
    assert.deepEqual(parsePath('a[1][2]'), ['a', 1, 2]);
  });

  it('rejects empty segments and prototype keys', () => {
    for (const bad of [
      '',
      '.a',
      'a..b',
      '[0]',
      'a.__proto__.b',
      'constructor',
    ]) {
      assert.throws(() => parsePath(bad), /invalid settings path/, bad);
    }
  });

  it('resolves ids inside arrays and refuses unknown keys unless creating', () => {
    const root = {
      channels: [{ id: 'telegram', group: null }, { id: 'slack' }],
      env: {},
    };
    assert.deepEqual(resolvePath(root, ['channels', 'slack']), ['channels', 1]);
    assert.deepEqual(resolvePath(root, ['channels', 'telegram', 'group']), [
      'channels',
      0,
      'group',
    ]);
    assert.throws(
      () => resolvePath(root, ['channels', 'discord']),
      /no element "discord"/
    );
    assert.throws(() => resolvePath(root, ['nope']), /no key "nope"/);
    assert.deepEqual(resolvePath(root, ['env', 'FOO'], { create: true }), [
      'env',
      'FOO',
    ]);
    assert.deepEqual(resolvePath(root, ['channels', 2], { create: true }), [
      'channels',
      2,
    ]);
    assert.throws(
      () => resolvePath(root, ['channels', 5], { create: true }),
      /no element 5/
    );
  });

  it('gets, sets and deletes in place', () => {
    /** @type {any} */
    const root = { list: [1, 2, 3], nested: {} };
    setAt(root, ['nested', 'a', 'b'], 1);
    setAt(root, ['fresh', 0], 'x');
    assert.deepEqual(root.nested, { a: { b: 1 } });
    assert.deepEqual(root.fresh, ['x']);
    assert.equal(getAt(root, ['nested', 'a', 'b']), 1);
    assert.equal(getAt(root, ['missing', 'deep']), undefined);
    deleteAt(root, ['list', 1]);
    deleteAt(root, ['nested', 'a']);
    assert.deepEqual(root.list, [1, 3]);
    assert.deepEqual(root.nested, {});
    assert.equal(
      formatPath(['messaging', 'channels', 0, 'group']),
      'messaging.channels[0].group'
    );
  });
});

describe('coerceValue', () => {
  const schema = {
    type: 'object',
    properties: {
      maxJobs: { type: 'integer' },
      ratio: { type: 'number' },
      enabled: { type: 'boolean' },
      mode: { type: 'string', enum: ['tmux', 'headless'] },
      model: { anyOf: [{ type: 'string' }, { type: 'null' }] },
      labels: { type: 'array', items: { type: 'string' } },
      ports: { type: 'array', items: { type: 'integer' } },
      env: { type: 'object', additionalProperties: { type: 'string' } },
    },
  };
  /**
   * @param {string} key
   * @returns {ReturnType<typeof schemaAt>}
   */
  const node = key => schemaAt(schema, [key]);

  it('follows the schema type at the path', () => {
    assert.equal(coerceValue('4', node('maxJobs')), 4);
    assert.throws(
      () => coerceValue('4.5', node('maxJobs')),
      /expected an integer/
    );
    assert.equal(coerceValue('0.25', node('ratio')), 0.25);
    assert.throws(
      () => coerceValue('lots', node('ratio')),
      /expected a number/
    );
    assert.equal(coerceValue('off', node('enabled')), false);
    assert.equal(coerceValue('headless', node('mode')), 'headless');
    assert.throws(
      () => coerceValue('screen', node('mode')),
      /expected one of tmux, headless/
    );
    assert.equal(coerceValue('null', node('model')), null);
    assert.equal(coerceValue('opus', node('model')), 'opus');
    assert.deepEqual(coerceValue('a, b,,c', node('labels')), ['a', 'b', 'c']);
    assert.deepEqual(coerceValue('', node('labels')), []);
    assert.deepEqual(coerceValue('[x, y]', node('labels')), ['x', 'y']);
    assert.deepEqual(coerceValue('80,443', node('ports')), [80, 443]);
    assert.deepEqual(coerceValue('{"FOO": "1"}', node('env')), { FOO: '1' });
    assert.throws(() => coerceValue('[1]', node('env')), /expected a mapping/);
  });

  it('walks additionalProperties and array items', () => {
    assert.deepEqual(schemaAt(schema, ['env', 'ANY']), { type: 'string' });
    assert.deepEqual(schemaAt(schema, ['labels', 3]), { type: 'string' });
    assert.equal(schemaAt(schema, ['maxJobs', 'x']), null);
  });

  it('reads YAML scalars without a schema node', () => {
    assert.equal(coerceValue('12', null), 12);
    assert.equal(coerceValue('true', null), true);
    assert.equal(coerceValue('hello', null), 'hello');
    assert.deepEqual(coerceValue('{a: 1}', null), { a: 1 });
  });
});

describe('parseDurationSec', () => {
  it('converts units to seconds', () => {
    assert.equal(parseDurationSec('90'), 90);
    assert.equal(parseDurationSec('90s'), 90);
    assert.equal(parseDurationSec('15m'), 900);
    assert.equal(parseDurationSec('12h'), 43_200);
    assert.equal(parseDurationSec('30d'), 2_592_000);
    assert.equal(parseDurationSec('2w'), 1_209_600);
    assert.throws(() => parseDurationSec('soon'), /expected a duration/);
  });
});

describe('time output', () => {
  const now = Date.UTC(2026, 11, 14, 12);

  it('rounds before picking the unit', () => {
    assert.equal(formatTime(now + 3_600_000 - 5, now), 'in 1h');
    assert.equal(formatTime(now - 86_400_000 + 5, now), '1d ago');
    assert.equal(formatTime(now - 90 * 60_000, now), '2h ago');
    assert.equal(formatTime(now - 59 * 60_000, now), '59m ago');
    assert.equal(formatTime(now - 10_000, now), 'just now');
    assert.equal(formatTime(null, now), '-');
  });

  it('shows timestamps in human YAML as ISO and relative times', () => {
    assert.deepEqual(
      humanTimes(
        {
          name: 'web',
          createdAt: now - 7_200_000,
          labels: [{ since: now }],
          maxAttempts: 3,
        },
        '',
        now
      ),
      {
        name: 'web',
        createdAt: '2026-12-14T10:00:00.000Z (2h ago)',
        labels: [{ since: '2026-12-14T12:00:00.000Z (just now)' }],
        maxAttempts: 3,
      }
    );
  });
});
