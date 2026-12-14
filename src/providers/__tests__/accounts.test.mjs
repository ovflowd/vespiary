import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { accountHome } from '../accounts.mjs';

describe('account homes', () => {
  it('keeps account homes inside VESPIARY_HOME', () => {
    assert.equal(accountHome('/v', 'acc_1'), '/v/accounts/acc_1');
    assert.throws(() => accountHome('/v', '../etc'), TypeError);
  });
});
