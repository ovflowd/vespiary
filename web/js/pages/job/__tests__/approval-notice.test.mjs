import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { renderer } from '../../../__tests__/nodes.mjs';
import { stubWindow } from '../../../__tests__/window.mjs';
import { Notice } from '../../../components/notice.mjs';
import { joinedText } from './joined-text.mjs';

// The router reads the location when it loads.
stubWindow('#/jobs/j_1');
const { ApprovalNotice } = await import('../approval-notice.mjs');
const { ApprovalKind } = await import('../../../components/approval-card.mjs');

const expandKind = renderer(type => type === ApprovalKind);

/**
 * @param {any} node - The notice whose approval kind is rendered
 * @returns {string} The visible text of the rendered approval notice
 */
const text = node => joinedText(expandKind(node));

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
