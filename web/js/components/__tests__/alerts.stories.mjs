import { expect, userEvent } from 'storybook/test';

import { Alerts } from '../alerts.mjs';

/** @import {Meta,StoryObj} from '@storybook/preact-vite' */

/** @param {number} id - Example number
 * @param {Record<string,unknown>} data - Alert fields */
const occurrence = (id, data) => ({
  type: 'alert',
  subject: { kind: 'job', id: `job${id}` },
  nodeId: 'local',
  id,
  at: Date.now() - id * 60000,
  data: { subjectTitle: 'Make history searchable', ...data },
});
const rounds = Array.from({ length: 12 }, (_, i) => ({
  head: `${'ab123cd'.repeat(5)}abcde`,
  reviewId: `review${i}`,
  verdict: 'CHANGES REQUESTED',
  blockers: 7,
  minors: 1,
}));
const events = [
  occurrence(1, {
    alertTitle: 'Review stuck: owner decision required',
    severity: 'critical',
    cta: 'Decide',
    details: { rounds },
  }),
  ...Array.from({ length: 14 }, (_, i) =>
    occurrence(i + 2, {
      alertTitle: 'Review failed',
      cta: 'Review',
      severity: 'warning',
      dedupeKey: 'retry',
    })
  ),
  ...[16, 17, 18].map(id =>
    occurrence(id, {
      alertTitle: 'Ready to land',
      kind: 'review.autopilot',
      status: 'approved',
      severity: 'info',
      cta: 'Land',
      sha: rounds[0].head,
      subjectTitle: `Change ${id}`,
    })
  ),
  occurrence(19, { alertTitle: 'Merge landed', severity: 'success' }),
  occurrence(20, {
    alertTitle: 'Branch saved',
    severity: 'info',
    resolved: true,
  }),
];

/** @type {Meta<typeof Alerts>} */
export default {
  title: 'Data/Alerts',
  component: Alerts,
  args: { events, names: new Map(), full: true },
};

/** @type {StoryObj<typeof Alerts>} */
export const Repeated = {
  play: async ({ canvas }) => {
    await userEvent.click(
      canvas.getByRole('button', { name: /Review failed/ })
    );
    await expect(canvas.getByText('×14')).toBeVisible();
    await expect(canvas.getByText('3 ready to land')).toBeVisible();
  },
};

/** @type {StoryObj<typeof Alerts>} */
export const LongDetails = {
  play: async ({ canvas }) => {
    await userEvent.click(canvas.getByRole('button', { name: /Review stuck/ }));
    await expect(canvas.getByRole('table')).toBeVisible();
  },
};

/** @type {StoryObj<typeof Alerts>} */
export const Resolved = {
  play: async ({ canvas }) => {
    await userEvent.click(canvas.getByRole('button', { name: 'History' }));
    await expect(canvas.getByText('Resolved')).toBeVisible();
  },
};

/** @type {StoryObj<typeof Alerts>} */
export const Empty = { args: { events: [], full: false } };
