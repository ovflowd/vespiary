import { ChangeList, writeLines } from '../change-list.mjs';
import { pricingChanges, PRICING_FILES } from './pricing-changes.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

const PAGES = [
  ...PRICING_FILES.slice(0, -1),
  'legal/terms-2027.html',
  ...PRICING_FILES.slice(-1),
];

/** @type {Meta<typeof ChangeList>} */
export default {
  title: 'Data/ChangeList',
  component: ChangeList,
  args: { label: 'Files of P4MX' },
};

/** @type {StoryObj<typeof ChangeList>} */
export const Short = {
  args: {
    lines: writeLines({
      changes: [
        { path: 'pricing/index.html', action: 'modify' },
        { path: 'pricing/plans.json', action: 'add' },
      ],
      skipped: [],
    }),
  },
};

/** @type {StoryObj<typeof ChangeList>} */
export const LongWithDeletes = {
  args: {
    lines: writeLines({
      changes: pricingChanges(PAGES),
      skipped: [
        { path: 'pricing/uploads/hero.mp4', reason: 'excluded by the project' },
      ],
    }),
  },
};
