import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { stubWindow } from '../../__tests__/window.mjs';
import { Badge } from '../ui/badge.mjs';
import { StateBadge } from '../ui/state-badge.mjs';

// The router reads the location when it loads.
stubWindow('#/approvals');
const { ApprovalKind, ApprovalState } = await import('../approval-card.mjs');

describe('ApprovalKind', () => {
  it("names Vespiary's own kinds in words", () => {
    assert.equal(ApprovalKind({ kind: 'source.write' }), 'Write back files');
    assert.equal(ApprovalKind({ kind: 'queue.clear' }), 'Clear the queue');
  });

  it("shows any other kind as code, so it cannot pass for one of Vespiary's", () => {
    for (const kind of ['deploy', 'write_back_files', 'Clear the queue']) {
      const node = /** @type {any} */ (ApprovalKind({ kind }));
      assert.equal(node.type, 'code');
      assert.equal(node.props.children, kind);
    }
  });
});

describe('ApprovalState', () => {
  it('reads a cancelled approval as withdrawn', () => {
    const node = /** @type {any} */ (ApprovalState({ state: 'cancelled' }));
    assert.equal(node.type, Badge);
    assert.equal(node.props.tone, 'neutral');
    assert.equal(node.props.children, 'Withdrawn');
  });

  it('reads one that a person dismissed as dismissed', () => {
    const node = /** @type {any} */ (
      ApprovalState({ state: 'cancelled', dismissed: true })
    );
    assert.equal(node.props.children, 'Dismissed');
  });

  it('tints approved and denied, and leaves pending to StateBadge', () => {
    const tone = (/** @type {string} */ state) =>
      /** @type {any} */ (ApprovalState({ state })).props.tone;
    assert.equal(tone('approved'), 'ok');
    assert.equal(tone('denied'), 'danger');
    assert.equal(tone('expired'), 'neutral');
    const pending = /** @type {any} */ (ApprovalState({ state: 'pending' }));
    assert.equal(pending.type, StateBadge);
  });
});

const { CommitChip, reviewRounds } = await import('../approval-review.mjs');
describe('compact approval layout', () => {
  it('displays seven characters and copies the whole legacy revision', () => {
    const head = `abcdef1${'2'.repeat(33)}`;
    const chip = /** @type {any} */ (CommitChip({ head }));
    assert.equal(chip.props.children[0].props.children, 'abcdef1');
    assert.equal(chip.props.children[1].props.text, head);
    assert.deepEqual(
      reviewRounds({
        history: `#1 j_example ${head} changes requested (2 blockers, 1 MINOR)`,
      }),
      [
        {
          jobId: 'j_example',
          head,
          result: 'changes requested',
          blockers: 2,
          minors: 1,
        },
      ]
    );
  });
});
