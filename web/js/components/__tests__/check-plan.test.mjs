import assert from 'node:assert/strict';
import { it } from 'node:test';

import { wordsOf } from '../../lib/html.mjs';
import { CheckPlan } from '../check-plan.mjs';

/** @param {[number,number][]} counts - Held and tried of each left-out check
 * @returns {string} What the badge says */
const badge = counts =>
  wordsOf(
    CheckPlan({
      candidate: 'a',
      plan: {
        candidate: 'a',
        of: 4,
        kept: [],
        followed: true,
        left: counts.map(([held, tried], i) => ({
          name: `check ${i}`,
          how: 'skip',
          sure: 97,
          text: '',
          stopped: 0,
          proof: { held, tried },
        })),
      },
    })
  );

it('counts the least proven check, and one not measured before it', () => {
  assert.match(
    badge([
      [34, 34],
      [33, 34],
    ]),
    /right 33 of 34 times/
  );
  assert.match(
    badge([
      [8, 10],
      [9, 9],
    ]),
    /not measured yet \(9 of 10\)/
  );
  assert.match(
    badge([
      [10, 10],
      [0, 0],
    ]),
    /not measured yet \(0 of 10\)/
  );
});
