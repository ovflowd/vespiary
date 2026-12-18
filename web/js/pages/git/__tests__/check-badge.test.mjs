import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { Badge } from '../../../components/ui.mjs';
import { CheckBadge } from '../shared.mjs';

const CHECK = {
  status: 'warn',
  detail:
    'no account on a known host to check the key against (set the profile account)',
};

/**
 * The element children of a rendered node or list, text dropped.
 *
 * @param {any} node - A node of the html tag's output, or a list of them
 * @returns {any[]} The elements
 */
const elements = node =>
  [Array.isArray(node) ? node : node?.props?.children]
    .flat(Infinity)
    .filter(child => child && typeof child === 'object');

describe('CheckBadge', () => {
  it("keeps a table cell to the badge, the check's detail in its tooltip", () => {
    const badge = /** @type {any} */ (CheckBadge({ check: CHECK }));
    assert.equal(badge.type, Badge);
    assert.equal(badge.props.tone, 'warn');
    assert.equal(badge.props.detail, CHECK.detail);
    assert.equal(badge.props.children, 'warn');
  });

  it('shows the detail under the badge in a list of checks', () => {
    const [badge, detail, ...rest] = elements(
      CheckBadge({ check: CHECK, inline: true })
    );
    assert.equal(badge.type, Badge);
    assert.equal(badge.props.detail, undefined);
    assert.equal(detail.props.class, 'muted small');
    assert.equal(detail.props.children, CHECK.detail);
    assert.deepEqual(rest, []);
  });

  it('says when there was no check yet', () => {
    const badge = /** @type {any} */ (CheckBadge({ check: null }));
    assert.equal(badge.type, Badge);
    assert.equal(badge.props.children, 'not checked');
  });
});
