import { ChangeList, writeLines } from '../change-list.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

const PAGES = [
  'index.html',
  'plans.json',
  'compare.html',
  'faq.html',
  'enterprise.html',
  'styles/pricing.css',
  'scripts/toggle.js',
  'img/team.svg',
  'i18n/de.json',
  'i18n/fr.json',
  'legal/terms-2027.html',
  'sitemap.xml',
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
      changes: [
        ...PAGES.map((path, index) => ({
          path: `pricing/${path}`,
          action: index < 2 ? 'modify' : 'add',
        })),
        { path: 'pricing/plans-2026.json', action: 'delete' },
      ],
      skipped: [
        { path: 'pricing/uploads/hero.mp4', reason: 'excluded by the project' },
      ],
    }),
  },
};
