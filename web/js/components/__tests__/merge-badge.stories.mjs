import { expect, userEvent, within } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { mergeEntries, pending } from '../../lib/merge-queue.mjs';
import { MergeList } from '../../pages/merge-queue.mjs';
import { MergeBadge } from '../merge-badge.mjs';
import { Tabs, TabPanel } from '../tabs.mjs';
import { Badge, StateBadge } from '../ui.mjs';

export default {
  title: 'Pages/MergeQueue',
  component: MergeBadge,
  subcomponents: { MergeList, StateBadge },
};

const entries = [
  'rebasing',
  'checking',
  'needs decision',
  'landing',
  'waiting',
  'waiting',
  'landed',
  'failed',
].map((state, i) => ({
  title:
    [
      'Polish job filters',
      'Add a branch selector',
      'Update docs',
      'Show build times',
    ][i] ?? 'Refresh dashboard navigation',
  reviewedAt: Date.now() - 600000,
  parentId: i === 1 ? 'j_parent' : undefined,
  verdict: 'APPROVED',
  id: `j_work_${i}`,
  review: `j_review_${i}`,
  state,
  head: 'e17ca239'.repeat(5),
  base: 'bd72091a',
  candidate: i > 1 ? '26dab488' : undefined,
  priority: 0,
  depends: [],
  integration: `j_integration_${i}`,
  reason: state === 'failed' ? 'New failure in npm test' : undefined,
}));
const lane = {
  commitRoot: 'https://github.com/example/dashboard/commit/',
  project: 'project',
  name: 'Dashboard',
  base: 'main',
  checks: [['npm', 'test']],
  entries,
  requireSignature: true,
};

/** @param {typeof lane & {paused?:boolean}} queue - Sample project */
function panel(queue) {
  return html`<${Tabs}
      label="Queue views"
      tabs=${[
        { id: 'jobs', label: 'Jobs' },
        {
          id: 'merge',
          label: html`Merge queue
            <${Badge} plain=${true}
              >${queue.entries.filter(pending).length}<//
            >`,
        },
      ]}
      value="merge"
      onChange=${() => {}}
    />
    <${TabPanel} id="merge"
      ><${MergeList}
        projects=${[{ id: lane.project, name: lane.name, sourceKind: 'git', source: 'https://github.com/example/dashboard' }]}
        resource=${{ data: [queue] }}
    /><//> `;
}
export const Empty = { render: () => panel({ ...lane, entries: [] }) };
/** @type {import('@storybook/preact-vite').StoryObj} */
export const Several = {
  render: () => panel(lane),
  play: async ({ canvasElement }) => {
    const [title] = within(canvasElement).getAllByText(
      'Refresh dashboard navigation'
    );
    const card = title.closest('.merge-lane');
    const cell = title.closest('td');
    if (!(card instanceof HTMLElement) || !cell) {
      throw new Error('Missing work cell');
    }
    const original = card.style.width;
    try {
      const widths = matchMedia('(width < 720px)').matches
        ? [320, 390]
        : [720, 820, 940];
      for (const width of widths) {
        card.style.width = `${width}px`;
        const rect = title.getBoundingClientRect();
        await expect(rect.width).toBeGreaterThan(0);
        await expect(rect.right).toBeLessThanOrEqual(
          cell.getBoundingClientRect().right
        );
      }
    } finally {
      card.style.width = original;
    }
  },
};
export const Paused = { render: () => panel({ ...lane, paused: true }) };
export const Rebasing = {
  render: () => panel({ ...lane, entries: [entries[0]] }),
};
export const Blocked = {
  render: () =>
    panel({
      ...lane,
      entries: [
        {
          ...entries[2],
          state: 'blocked',
          reason: 'Waiting for the required build check',
        },
      ],
    }),
};
export const Failed = {
  render: () => panel({ ...lane, entries: [entries[7]] }),
};
export const LongTitles = {
  render: () =>
    panel({
      ...lane,
      entries: [
        {
          ...entries[4],
          title:
            'Handle long branch names in the project picker and preserve the selected project after navigation'.repeat(
              3
            ),
        },
      ],
    }),
};
export const ManyEntries = {
  render: () =>
    panel({
      ...lane,
      entries: Array.from({ length: 20 }, (_, i) => ({
        ...entries[4],
        id: `work_${i}`,
        title: `Update dashboard panel ${i + 1}`,
      })),
    }),
};
export const Badges = {
  render: () =>
    html`<div class="stack">
      ${mergeEntries([lane]).map(merge => html`<div><${StateBadge} state="succeeded" /> <${MergeBadge} job=${{ state: 'succeeded', merge }} /></div>`)}
    </div>`,
};

/** @type {import('@storybook/preact-vite').StoryObj} */
export const Selection = {
  render: () => panel(lane),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByLabelText('Select all editable entries'));
    await expect(canvas.getByText('6 selected')).toBeVisible();
    await expect(
      canvas.getByRole('button', {
        name: 'Raise priority of selected waiting entries',
      })
    ).toBeVisible();
    await userEvent.click(canvas.getByText('Landed (1)'));
    if (matchMedia('(width < 720px)').matches) {
      const buttons = canvas.getAllByLabelText('Entry details');
      await userEvent.click(buttons.at(-1) ?? buttons[0]);
    }
    await expect(canvas.getByRole('link', { name: '26dab48' })).toBeVisible();
  },
};
