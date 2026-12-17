import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { PushNotice } from '../push-notice.mjs';

/**
 * Every string under a node, joined.
 *
 * @param {any} node - A node of the html tag's output
 * @returns {string} Its text
 */
const text = node => {
  if (node === null || typeof node !== 'object') {
    return node === null || node === undefined ? '' : String(node);
  }

  if (Array.isArray(node)) {
    return node.map(text).join('');
  }

  return text(node.props?.children);
};

describe('job page push notice', () => {
  it('names the reason a branch was not pushed', () => {
    const notice = /** @type {any} */ (
      PushNotice({ reason: 'GH013: unverified signature' })
    );
    assert.match(notice?.props.class ?? '', /\bwarn\b/);
    assert.equal(notice?.props.role, 'status');
    assert.match(text(notice), /Branch not pushed/);
    assert.match(text(notice), /GH013: unverified signature/);
  });

  it('shows nothing when the branch is fine', () => {
    assert.equal(PushNotice({ reason: null }), null);
  });
});
