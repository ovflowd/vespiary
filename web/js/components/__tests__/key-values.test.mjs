import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { KeyValues } from '../key-values.mjs';

describe('KeyValues', () => {
  it('KeyValues is a dl, small on request', () => {
    const list = /** @type {any} */ (
      KeyValues({ small: true, children: null })
    );
    assert.equal(list.type, 'dl');
    assert.equal(list.props.class, 'kv small');
  });
});
