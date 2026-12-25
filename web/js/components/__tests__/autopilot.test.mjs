import assert from 'node:assert/strict';
import { it } from 'node:test';

import {
  findingStatus,
  reviewNumber,
  roundLabel,
} from '../../lib/review-history.mjs';

it('marks only explicitly linked findings as filed', () => {
  const title = 'Same title';
  const history = [{ reviewId: 'r', blockers: [], minors: [title, title] }];
  for (const findingKey of [undefined, 'other:0', 'r:1', 'r:0']) {
    const job = {
      autopilot: { history, followUps: [title] },
      followUps: [{ title, findingKey }],
    };
    assert.equal(
      findingStatus(job, 0, 0),
      findingKey === 'r:0' ? 'Follow-up filed' : 'Open'
    );
  }
});

it('keeps review numbers and dispute rulings across failed attempts', () => {
  for (const failures of [0, 1, 2]) {
    const failed = Array.from({ length: failures }, () => ({
      reviewedSha: null,
    }));
    const history = [
      ...failed,
      { reviewedSha: 'a', blockers: ['issue'] },
      ...failed,
      { reviewedSha: 'b', rulings: [{ id: 'B1', status: 'dismissed' }] },
    ];
    assert.equal(reviewNumber(history, failures), 1);
    assert.equal(roundLabel(history, failures), 'Round 1');
    if (failures) {
      assert.equal(roundLabel(history, 0), 'Round 1, failed attempt');
    }
    assert.equal(reviewNumber(history, history.length - 1), 2);
    assert.equal(reviewNumber(history, failures, { round: 4 }), 4);
    assert.equal(
      findingStatus({ autopilot: { history } }, failures, 0),
      'Downgraded'
    );
  }
});
