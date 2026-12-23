import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { Badge } from '../../../components/ui.mjs';
import { CheckBadge } from '../shared.mjs';

const CHECK = {
  status: 'warn',
  detail:
    'no account on a known host to check the key against (set the profile account)',
};

describe('CheckBadge', () => {
  it("keeps a table cell to the badge, the check's detail in its tooltip", () => {
    const badge = /** @type {any} */ (CheckBadge({ check: CHECK }));
    assert.equal(badge.type, Badge);
    assert.equal(badge.props.tone, 'warn');
    assert.equal(badge.props.detail, CHECK.detail);
    assert.equal(badge.props.children, 'Warning');
  });

  it('says when there was no check yet', () => {
    const badge = /** @type {any} */ (CheckBadge({ check: null }));
    assert.equal(badge.type, Badge);
    assert.equal(badge.props.children, 'Not tested');
  });
});
