import { useState } from 'preact/hooks';
import { expect, fn, spyOn, userEvent, waitFor } from 'storybook/test';

import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { AlertFeed } from '../../pages/alerts.mjs';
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
    alertTitle: 'Branch not pushed',
    severity: 'warning',
    resolved: true,
    resolution: 'Branch saved',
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
    await expect(canvas.getByText('Branch saved')).toBeVisible();
    await expect(canvas.queryByRole('checkbox')).toBeNull();
    const chips = canvas.getByRole('group', { name: 'Filter alerts' });
    const search = canvas.getByRole('searchbox', { name: 'Search' });
    await expect(chips.getBoundingClientRect().left).toBe(
      search.getBoundingClientRect().left
    );
  },
};

/** @type {StoryObj<typeof Alerts>} */
export const Empty = {
  args: { events: [], full: false },
  play: async ({ canvas }) => {
    await expect(canvas.getByText('Nothing needs action.')).toBeVisible();
  },
};

const mixed = [
  occurrence(1, { alertTitle: 'Push failed', cta: 'Open job' }),
  occurrence(45, {
    alertTitle: 'Cleanup failed',
    severity: 'critical',
    cta: 'Open job',
    stale: true,
  }),
  occurrence(2, {
    alertTitle: 'All provider accounts at usage limit',
    severity: 'warning',
    cta: 'Open log',
    details: { resetsAt: Date.now() + 3_600_000 },
  }),
  occurrence(3, { alertTitle: 'Merge landed', severity: 'success' }),
];

/** @type {StoryObj<typeof Alerts>} */
export const NeedsAction = {
  args: { events: mixed, full: false },
  play: async ({ canvas }) => {
    await expect(canvas.getAllByRole('listitem')).toHaveLength(1);
    await expect(
      canvas.getByRole('link', { name: 'Push failed' })
    ).toBeVisible();
    await expect(
      canvas.getByRole('link', { name: 'View all alerts' })
    ).toBeVisible();
  },
};

/** @type {StoryObj<typeof Alerts>} */
export const Stale = {
  args: { events: mixed },
  play: async ({ canvas }) => {
    const rows = canvas.getAllByRole('listitem');
    await expect(rows).toHaveLength(4);
    await expect(rows.at(-1)).toHaveTextContent(/Cleanup failed.*Stale/);
    await userEvent.click(canvas.getByRole('button', { name: 'Info' }));
    await expect(canvas.queryByText('Cleanup failed')).toBeNull();
    await expect(canvas.getByText('Merge landed')).toBeVisible();
    await userEvent.click(
      canvas.getByRole('button', { name: 'Needs action 1' })
    );
    await expect(canvas.getAllByRole('listitem')).toHaveLength(1);
  },
};

/** @type {StoryObj<typeof Alerts>} */
export const Observer = {
  parameters: { rights: { admin: false, projects: null, actions: [] } },
  args: { events: [events[0]], full: false },
  play: async ({ canvas }) => {
    await expect(canvas.getByText('Nothing needs action.')).toBeVisible();
  },
};

/** @type {StoryObj<typeof Alerts>} */
export const Dismiss = {
  args: { dismiss: fn(async () => {}) },
  play: async ({ args, canvas }) => {
    await userEvent.click(
      canvas.getByRole('checkbox', { name: 'Select Review failed' })
    );
    await userEvent.click(
      canvas.getByRole('checkbox', { name: 'Select Ready to land' })
    );
    await userEvent.click(canvas.getByRole('button', { name: 'Actions' }));
    await userEvent.click(
      canvas.getByRole('menuitem', { name: /Dismiss for everyone/ })
    );
    await waitFor(() =>
      // The newest repeat stands for its group, but each landing for itself.
      expect(args.dismiss).toHaveBeenCalledWith([2, 16, 17, 18])
    );
  },
};

/** The orchestrator recovers as soon as someone starts typing to it.
 * @param {{full:boolean}} props - Alerts or Overview */
function RecoveringFeed({ full }) {
  const [resolved, recover] = useState(false);
  const stale = occurrence(1, {
    alertTitle: 'Orchestrator idle with work waiting',
    kind: 'orchestrator.stale',
    orchestratorId: 'second',
    severity: 'warning',
    cta: 'Wake',
    resolved,
  });
  return html`<div onInputCapture=${() => recover(true)}>
    <${Alerts} events=${[stale]} names=${new Map()} full=${full} />
  </div>`;
}

/** @param {boolean} full - Alerts or Overview
 * @returns {StoryObj<typeof Alerts>} The text outlives the row */
const wake = full => ({
  render: () => html`<${RecoveringFeed} full=${full} />`,
  play: async ({ canvas }) => {
    await userEvent.click(canvas.getByRole('button', { name: 'Wake' }));
    const dialog = canvas.getByRole('dialog', { name: 'Nudge second' });
    await userEvent.type(canvas.getByRole('textbox'), 'Keep this draft');
    await waitFor(() =>
      expect(canvas.queryByRole('button', { name: 'Wake', hidden: true })).toBe(
        null
      )
    );
    await expect(dialog).toBeVisible();
    await expect(canvas.getByRole('textbox')).toHaveValue('Keep this draft');
    await userEvent.click(canvas.getByRole('button', { name: 'Cancel' }));
  },
});
export const WakeFromAlerts = wake(true);
export const WakeFromOverview = wake(false);

/** @type {StoryObj<typeof Alerts>} */
export const OlderHistory = {
  beforeEach: () => {
    const get = spyOn(api, 'get').mockImplementation(async path => {
      if (!path.includes('alerts=history')) {
        return { events: [] };
      }
      const older = path.includes('before=');
      const title = older ? 'Older incident' : 'Recent incident';
      return {
        events: [
          occurrence(older ? 2 : 1, { resolved: true, alertTitle: title }),
        ],
        next: older ? null : 'cursor',
      };
    });
    return () => get.mockRestore();
  },
  render: () => html`<${AlertFeed} full />`,
  play: async ({ canvas }) => {
    const history = await canvas.findByRole('button', { name: 'History' });
    await userEvent.click(history);
    await userEvent.type(canvas.getByRole('searchbox'), 'incident');
    await userEvent.click(
      canvas.getByRole('button', { name: 'Load older alerts' })
    );
    const older = await canvas.findByText('Older incident');
    await expect(older).toBeVisible();
    await expect(canvas.getByRole('searchbox')).toHaveValue('incident');
  },
};
