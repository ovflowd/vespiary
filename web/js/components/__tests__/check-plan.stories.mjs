import { expect, userEvent, within } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { CheckPlan } from '../check-plan.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */
/** @import { CheckPlanShown } from '../../check-types.d.ts' */

/** @type {Meta<typeof CheckPlan>} */
export default {
  title: 'Components/CheckPlan',
  component: CheckPlan,
};

/** @type {CheckPlanShown} */
const plan = {
  candidate: 'a',
  left: [
    {
      name: 'e2e',
      how: 'skip',
      sure: 97,
      text: 'Only the price model changed.',
      stopped: 2,
      proof: { held: 33, tried: 34 },
    },
    {
      name: 'unit',
      how: 'only',
      sure: 99,
      text: '',
      files: ['test/price.test.js', 'test/cart.test.js'],
      stopped: 0,
      proof: { held: 3, tried: 3 },
    },
  ],
  kept: [{ name: 'upgrade', why: 'it failed in this work before' }],
  of: 4,
};

/** @param {CheckPlanShown} shown - What the queue noted
 * @param {string} label - Of the badge
 * @param {RegExp[]} says - What its detail holds
 * @returns {StoryObj} Story */
const story = (shown, label, says) => ({
  render: () => html`<${CheckPlan} plan=${shown} candidate="a" />`,
  play: async ({ canvas, canvasElement }) => {
    const badge = canvas.getByText(label);
    await expect(badge).toBeVisible();
    await userEvent.tab();
    const page = within(canvasElement.ownerDocument.body);
    const detail = await page.findByRole('tooltip');
    for (const text of says) {
      await expect(detail).toHaveTextContent(text);
    }
  },
});

export const WouldLeaveOut = story(
  plan,
  'Would leave out 2 of 4 checks · not measured yet (3 of 10)',
  [
    /e2e: left out, reviewer 97 % sure/,
    /stopped 2 changes/,
    /right 33 of 34 times/,
    /unit: only 2 test files/,
    /upgrade runs: it failed/,
    /Least proven: unit/,
  ]
);

export const CheckedAgainstResults = story(
  { ...plan, left: [{ ...plan.left[0], proof: { held: 10, tried: 12 } }] },
  'Would leave out 1 of 4 checks · right 10 of 12 times',
  [/right 10 of 12 times/]
);

/** A plan that an older release stored has no counts. */
export const WithoutCounts = story(
  { ...plan, left: plan.left.map(({ proof: _proof, ...item }) => item) },
  'Would leave out 2 of 4 checks',
  [/e2e: left out/]
);

export const LeftOutCheckFailed = story(
  { ...plan, wrong: ['e2e'] },
  'Left-out check failed',
  [/Failed although the plan left it out: e2e/]
);

export const RunsEveryCheck = story(
  { ...plan, left: [] },
  'Would run every check',
  [/the queue runs every check/]
);

export const LeftOut = story(
  { ...plan, followed: true },
  'Left out 1 of 4 checks · not measured yet (3 of 10)',
  [
    /e2e: left out/,
    /unit: runs whole, though it needs only 2 test files/,
    /runs after landing/,
  ]
);

export const StoppedFollowing = story(
  { ...plan, off: true },
  'Would leave out 2 of 4 checks · not measured yet (3 of 10)',
  [/until the list of steps changes/]
);

/** A plan of an earlier candidate is not shown. */
export const AnotherCandidate = {
  render: () => html`<${CheckPlan} plan=${plan} candidate="b" />`,
  play: async (
    /** @type {{canvasElement:HTMLElement}} */ { canvasElement }
  ) => {
    await expect(canvasElement.querySelector('.badge')).toBeNull();
  },
};
