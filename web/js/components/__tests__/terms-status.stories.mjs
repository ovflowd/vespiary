import { fn } from 'storybook/test';

import { TermsStatus } from '../terms.mjs';

/** @type {import('@storybook/preact-vite').Meta<typeof TermsStatus>} */
export default {
  title: 'Integrations/TermsStatus',
  component: TermsStatus,
  args: { reload: fn() },
};

const item = { kind: 'github', id: 'git:demo' };
export const Legacy = { args: { item } };
export const Accepted = {
  args: {
    item: {
      ...item,
      acceptance: { person: 'Rae', at: Date.UTC(2026, 11, 19, 12) },
    },
  },
};
