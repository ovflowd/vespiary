import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { toPostgresPlaceholders } from '../placeholders.mjs';

describe('toPostgresPlaceholders', () => {
  it('numbers placeholders in order', () => {
    assert.equal(
      toPostgresPlaceholders('SELECT * FROM t WHERE a = ? AND b IN (?, ?)'),
      'SELECT * FROM t WHERE a = $1 AND b IN ($2, $3)'
    );
  });

  it('skips string literals, quoted identifiers and comments', () => {
    assert.equal(
      toPostgresPlaceholders(
        `SELECT '?', 'it''s ?', "col?" FROM t -- what?\nWHERE x = ? /* ? */ AND y = ?`
      ),
      `SELECT '?', 'it''s ?', "col?" FROM t -- what?\nWHERE x = $1 /* ? */ AND y = $2`
    );
  });
});
