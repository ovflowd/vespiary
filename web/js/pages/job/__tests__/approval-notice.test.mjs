import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { Notice } from '../../../components/notice.mjs';

// The router reads the location when it loads.
globalThis.window = /** @type {any} */ ({
  location: { hash: '#/jobs/j_1' },
  addEventListener() {},
  history: { replaceState() {} },
});
const { ApprovalNotice } = await import('../approval-notice.mjs');
const { ApprovalKind } = await import('../../../components/approval-card.mjs');

/**
 * Every string under a node, joined, an approval's kind rendered.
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

  if (node.type === ApprovalKind) {
    return text(ApprovalKind(node.props));
  }

  return text(node.props?.children);
};

/**
 * The links under a node.
 *
 * @param {any} node - A node of the html tag's output
 * @returns {string[]} Their targets
 */
const links = node => {
  if (node === null || typeof node !== 'object') {
    return [];
  }

  if (Array.isArray(node)) {
    return node.flatMap(links);
  }

  return [
    ...(node.type === 'a' ? [node.props.href] : []),
    ...links(node.props?.children),
  ];
};

describe('job page approval notice', () => {
  it('names what the job waits for and links where it is decided', () => {
    const notice = /** @type {any} */ (
      ApprovalNotice({
        approvals: [
          {
            ref: 'K7QF',
            kind: 'migration',
            summary: 'Run the **ledger migration**\nThe table is locked.',
            expiresAt: Date.now() + 60_000,
          },
        ],
      })
    );
    assert.equal(notice?.type, Notice);
    assert.equal(notice.props.tone, 'warn');
    assert.equal(notice.props.title, 'Waiting for an approval');
    assert.match(text(notice), /migration K7QF/);
    assert.match(text(notice), /Run the ledger migration/);
    assert.doesNotMatch(text(notice), /locked/);
    assert.deepEqual(links(notice), ['#/approvals?ref=K7QF']);
  });

  it('counts several, and shows nothing when none waits', () => {
    const approvals = ['A', 'B'].map(ref => ({
      ref,
      kind: 'deploy',
      summary: 'Deploy',
      expiresAt: Date.now() + 60_000,
    }));
    const notice = /** @type {any} */ (ApprovalNotice({ approvals }));
    assert.equal(notice.props.title, 'Waiting for 2 approvals');
    assert.equal(ApprovalNotice({ approvals: [] }), null);
  });
});
