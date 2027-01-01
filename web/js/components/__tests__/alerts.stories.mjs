import { useState } from 'preact/hooks';
import { expect, fn, spyOn, userEvent, waitFor, within } from 'storybook/test';

import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { AlertFeed } from '../../pages/alerts.mjs';
import { Alerts } from '../alerts.mjs';
import { ConfirmHost } from '../dialog.mjs';
import { NudgeDialog } from '../nudge-dialog.mjs';

/** @import { VNode } from 'preact' */
/** @import {Meta,StoryObj} from '@storybook/preact-vite' */

/** @param {number} id - Example number
 * @param {Record<string,unknown>} data - Alert fields
 * @returns {{ type: string; subject: { kind: string; id: string }; nodeId: string; id: number; at: number; data: { subjectTitle: string } }} The id, id and 60000.
 */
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
  subcomponents: { NudgeDialog },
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
    await expect(
      canvas.getByRole('table', { name: 'Review rounds' })
    ).toBeVisible();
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

/** @type {StoryObj<typeof Alerts>} */
export const EmptyPage = {
  args: { events: [] },
  play: async ({ canvas }) => {
    await expect(canvas.getByText('No open alerts')).toBeVisible();
    await expect(
      canvas.getByText('New alerts will appear here.')
    ).toBeVisible();
  },
};

/** @type {StoryObj<typeof Alerts>} */
export const EmptyFilters = {
  args: { events: [] },
  play: async ({ canvas }) => {
    await userEvent.click(canvas.getByRole('button', { name: 'Needs action' }));
    await expect(canvas.getByText('Nothing needs action')).toBeVisible();
    await userEvent.click(canvas.getByRole('button', { name: 'Info' }));
    await expect(canvas.getByText('No informational alerts')).toBeVisible();
    await userEvent.click(canvas.getByRole('button', { name: 'History' }));
    await expect(canvas.getByText('No past alerts')).toBeVisible();
    await userEvent.type(canvas.getByRole('searchbox'), 'cleanup');
    const noMatches = await canvas.findByText('No matching alerts');
    await expect(noMatches).toBeVisible();
    await userEvent.click(
      canvas.getByRole('button', { name: 'Reset filters' })
    );
    await expect(canvas.getByText('No open alerts')).toBeVisible();
  },
};

/** @type {StoryObj<typeof Alerts>} */
export const SelectMode = {
  args: { dismiss: fn(async () => {}) },
  play: async ({ canvas }) => {
    const select = canvas.getByRole('button', { name: 'Select' });
    const table = canvas.getByRole('table', { name: 'Alerts' });
    const card = table.closest('.card');
    await expect(card).not.toBeNull();
    await expect(card?.contains(select)).toBe(false);
    await expect(select.getBoundingClientRect().bottom).toBeLessThanOrEqual(
      Number(card?.getBoundingClientRect().top)
    );
    await userEvent.click(select);
    const bar = canvas.getByRole('group', { name: 'Bulk actions' });
    await expect(card?.contains(bar)).toBe(false);
    await expect(bar.getBoundingClientRect().bottom).toBeLessThanOrEqual(
      Number(card?.getBoundingClientRect().top)
    );
    const checkboxes = within(table).getAllByRole('checkbox');
    const left = checkboxes[0].getBoundingClientRect().left;
    for (const checkbox of checkboxes) {
      const row = checkbox.closest('tr');
      await expect(checkbox.closest('td')).toBe(row?.firstElementChild);
      const bounds = checkbox.getBoundingClientRect();
      const rowBounds = /** @type {HTMLTableRowElement} */ (
        row
      ).getBoundingClientRect();
      await expect(bounds.left).toBeCloseTo(left);
      await expect(
        Math.abs(
          bounds.y + bounds.height / 2 - rowBounds.y - rowBounds.height / 2
        )
      ).toBeLessThan(2);
    }
    await userEvent.click(checkboxes[1]);
    await expect(canvas.getByText('1 selected')).toBeVisible();
    await userEvent.click(
      canvas.getByRole('button', { name: /Review failed/ })
    );
    await expect(canvas.getByText('×14')).toBeVisible();
    await expect(table.querySelector('td[colspan]')).toHaveAttribute(
      'colspan',
      '5'
    );
    await userEvent.click(
      canvas.getByRole('button', { name: /Review failed/ })
    );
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
    const rows = canvas.getAllByRole('row').slice(1);
    await expect(rows).toHaveLength(4);
    await expect(rows.at(-1)).toHaveTextContent(/Cleanup failed.*Stale/);
    await userEvent.click(canvas.getByRole('button', { name: 'Info' }));
    await expect(canvas.queryByText('Cleanup failed')).toBeNull();
    await expect(canvas.getByText('Merge landed')).toBeVisible();
    await userEvent.click(
      canvas.getByRole('button', { name: 'Needs action 1' })
    );
    await expect(canvas.getAllByRole('row').slice(1)).toHaveLength(1);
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
  render: args => html`<${Alerts} ...${args} /><${ConfirmHost} />`,
  play: async ({ args, canvas }) => {
    await canvas.findByRole('button', { name: 'Select' });
    await userEvent.click(canvas.getByRole('button', { name: 'Select' }));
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
    const confirm = await canvas.findByRole('alertdialog');
    await userEvent.click(
      within(confirm).getByRole('button', { name: 'Dismiss 2 alerts' })
    );
    await waitFor(() =>
      expect(args.dismiss).toHaveBeenCalledWith([
        ...Array.from({ length: 14 }, (_, i) => i + 2),
        16,
        17,
        18,
      ])
    );
  },
};

/** The orchestrator recovers as soon as someone starts typing to it.
 * @param {{full:boolean}} props - Alerts or Overview
 * @returns {VNode} Markup for the alerts.
 */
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
      return {
        events: older
          ? [occurrence(100, { resolved: true, alertTitle: 'Older incident' })]
          : Array.from({ length: 60 }, (_, i) =>
              occurrence(i + 1, {
                resolved: true,
                alertTitle: `Recent incident ${i + 1}`,
              })
            ),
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
    const last = await canvas.findByText('Recent incident 60');
    await expect(canvas.queryByText('Older incident')).toBeNull();
    last.scrollIntoView();
    const older = await canvas.findByText('Older incident');
    await expect(older).toBeVisible();
    await expect(canvas.getByRole('searchbox')).toHaveValue('incident');
  },
};

/** @type {StoryObj<typeof Alerts>} */
export const SelectMatching = {
  args: { dismiss: fn(async () => {}) },
  render: args => html`<${Alerts} ...${args} /><${ConfirmHost} />`,
  play: async ({ args, canvas }) => {
    const search = canvas.getByRole('searchbox');
    await userEvent.type(search, 'Review failed');
    await waitFor(() =>
      expect(canvas.queryByText('3 ready to land')).toBeNull()
    );
    await canvas.findByRole('button', { name: 'Select' });
    await userEvent.click(canvas.getByRole('button', { name: 'Select' }));
    await waitFor(() =>
      expect(
        canvas.getAllByRole('checkbox', { name: /Select Review/ })
      ).toHaveLength(1)
    );
    await userEvent.click(canvas.getByLabelText('Select page'));
    const selected = await canvas.findByText('1 selected');
    await expect(selected).toBeVisible();
    await userEvent.click(canvas.getByRole('button', { name: 'Actions' }));
    await userEvent.click(
      canvas.getByRole('menuitem', { name: /Dismiss for everyone/ })
    );
    const confirm = await canvas.findByRole('alertdialog');
    await userEvent.click(
      within(confirm).getByRole('button', { name: 'Dismiss alert' })
    );
    await waitFor(() =>
      expect(args.dismiss).toHaveBeenCalledWith(
        Array.from({ length: 14 }, (_, i) => i + 2)
      )
    );
    await waitFor(() =>
      expect(
        canvas.queryByRole('checkbox', { name: 'Select Review failed' })
      ).toBeNull()
    );
  },
};

/** @type {StoryObj<typeof Alerts>} */
export const DismissWhileHistoryIsUnavailable = {
  beforeEach: () => {
    let dismissed = false;
    const get = spyOn(api, 'get').mockImplementation(async path => {
      if (path.includes('alerts=history') && dismissed) {
        throw new Error('History is unavailable');
      }
      return {
        events: path.includes('alerts=open') && !dismissed ? mixed : [],
        next: null,
      };
    });
    const post = spyOn(api, 'post').mockImplementation(async () => {
      dismissed = true;
      return { dismissed: mixed.length };
    });
    return () => {
      get.mockRestore();
      post.mockRestore();
    };
  },
  render: () => html`<${AlertFeed} full /><${ConfirmHost} />`,
  play: async ({ canvas }) => {
    await canvas.findByRole('button', { name: 'Select' });
    await userEvent.click(canvas.getByRole('button', { name: 'Select' }));
    const selectAll = await canvas.findByRole('checkbox', {
      name: 'Select page',
    });
    await userEvent.click(selectAll);
    await userEvent.click(canvas.getByRole('button', { name: 'Actions' }));
    await userEvent.click(
      canvas.getByRole('menuitem', { name: /Dismiss for everyone/ })
    );
    const confirm = await canvas.findByRole('alertdialog');
    await userEvent.click(
      within(confirm).getByRole('button', {
        name: /^Dismiss (?:alert|\d+ alerts)$/,
      })
    );
    const error = await canvas.findByText('History is unavailable');
    await expect(error).toBeVisible();
    await waitFor(() => expect(canvas.queryByText('Push failed')).toBeNull());
  },
};
