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
  id: `j_work_${i}`,
  review: `j_review_${i}`,
  state,
  head: 'e17ca239',
  base: 'bd72091a',
  candidate: i > 1 ? '26dab488' : undefined,
  priority: 0,
  depends: [],
  integration: `j_integration_${i}`,
  reason: state === 'failed' ? 'New failure in npm test' : undefined,
}));
const lane = {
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
      ><${MergeList} resource=${{ data: [queue] }}
    /><//> `;
}
export const Empty = { render: () => panel({ ...lane, entries: [] }) };
export const Several = { render: () => panel(lane) };
export const Paused = { render: () => panel({ ...lane, paused: true }) };
export const Badges = {
  render: () =>
    html`<div class="stack">
      ${mergeEntries([lane]).map(merge => html`<div><${StateBadge} state="succeeded" /> <${MergeBadge} job=${{ state: 'succeeded', merge }} /></div>`)}
    </div>`,
};

/** @type {import('@storybook/preact-vite').StoryObj<typeof MergeList>} */
export const NotSetUp = {
  render: () =>
    html`<${MergeList}
      resource=${{ data: [] }}
      projects=${[
        { id: 'p1', name: 'Dashboard', sourceKind: 'git' },
        { id: 'p2', name: 'Worker', sourceKind: 'git' },
        { id: 'p3', name: 'Files', sourceKind: 'path' },
      ]}
    />`,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByText('Merge queue is not set up')).toBeVisible();
    await expect(canvas.queryByRole('option', { name: 'Files' })).toBeNull();
    await userEvent.selectOptions(
      canvas.getByRole('combobox', { name: 'Project' }),
      'p2'
    );
    await expect(
      canvas.getByRole('link', { name: 'Open Git settings' })
    ).toHaveAttribute('href', '#/projects?edit=p2');
  },
};
