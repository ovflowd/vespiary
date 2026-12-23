import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { dataSummary, withoutRedacted } from '../data-details.mjs';

describe('dataSummary', () => {
  it('puts the telling keys first and keeps at most two', () => {
    assert.deepEqual(
      dataSummary({ note: 'x', size: 4, kind: 'merge', project: 'api' }),
      [
        ['project', 'api'],
        ['kind', 'merge'],
      ]
    );
  });

  it('puts a self-approval before everything else', () => {
    assert.deepEqual(
      dataSummary({ option: 'Land', note: 'ok', selfApproved: true }),
      [
        ['selfApproved', 'true'],
        ['option', 'Land'],
      ]
    );
  });

  it('keeps full tooltip values and skips nested, empty and redacted values', () => {
    assert.deepEqual(
      dataSummary({
        title: 'a'.repeat(40),
        options: { a: 1 },
        list: [1],
        blank: '',
        token: '[redacted]',
        ok: false,
      }),
      [
        ['ok', 'false'],
        ['title', 'a'.repeat(40)],
      ]
    );
  });

  it('sums up nothing that is not an object', () => {
    assert.deepEqual(dataSummary(null), []);
    assert.deepEqual(dataSummary(['a']), []);
  });
});

describe('withoutRedacted', () => {
  it('drops redacted values at any depth and counts them', () => {
    assert.deepEqual(
      withoutRedacted({
        token: '[redacted]',
        env: { apiKey: '[redacted]', CI: 'true' },
        list: [{ secret: '[redacted]', name: 'a' }],
      }),
      {
        value: { env: { CI: 'true' }, list: [{ name: 'a' }] },
        hidden: 3,
      }
    );
  });

  it('leaves data without redacted values as it is', () => {
    assert.deepEqual(withoutRedacted({ a: [1, null] }), {
      value: { a: [1, null] },
      hidden: 0,
    });
  });
});
