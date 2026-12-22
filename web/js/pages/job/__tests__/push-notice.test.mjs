import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { Notice } from '../../../components/notice.mjs';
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
    assert.equal(notice?.type, Notice);
    const box = /** @type {any} */ (Notice(notice.props));
    assert.match(box?.props.class ?? '', /\bwarn\b/);
    assert.equal(box?.props.role, 'status');
    assert.match(text(box), /Branch not pushed/);
    assert.match(text(box), /GH013: unverified signature/);
    assert.doesNotMatch(text(box), /Push again/);
    const retry = PushNotice({ reason: 'rejected', commit: 'abc1234' });
    assert.match(text(retry), /Saved commit abc1234.*Push again/);
  });

  it('shows nothing when the branch is fine', () => {
    assert.equal(PushNotice({ reason: null }), null);
  });
});
