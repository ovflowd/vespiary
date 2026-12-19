import { useState } from 'preact/hooks';
import { expect, userEvent, within } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { mergeEntries, pending } from '../../lib/merge-queue.mjs';
import { MergeList } from '../../pages/merge-queue.mjs';
import { MergeProjects } from '../../pages/settings/merge-project.mjs';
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

/** @type {import('@storybook/preact-vite').StoryObj} */
export const ConcurrentPolicies = {
  render: () => {
    const [open, show] = useState(false);
    const [closed, close] = useState(false);
    return open
      ? html`${!closed && html`<div><${MergeProjects} /><button onClick=${() => close(true)}>Close first editor</button></div>`}
          <${MergeProjects} />`
      : html`<button onClick=${() => show(true)}>Open editors</button>`;
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const real = globalThis.fetch;
    const original = 'a'.repeat(64);
    const project = {
      id: 'demo',
      name: 'Demo',
      sourceKind: 'git',
      version: original,
      providerOverrides: { claude: 'opus' },
    };
    const properties = {
      waitForRequiredCI: { type: 'boolean' },
      maxRetries: { type: 'integer' },
    };
    const writes = /** @type {any[]} */ ([]);
    globalThis.fetch = async (input, init) => {
      const path = new URL(String(input), location.href).pathname;
      if (path.endsWith('/projects')) {
        return Response.json({ projects: [project] });
      }
      if (path.endsWith('/settings/schema')) {
        return Response.json({ sections: { mergeQueue: { properties } } });
      }
      if (path.endsWith('/settings/mergeQueue')) {
        return Response.json({
          value: { waitForRequiredCI: false, maxRetries: 1 },
        });
      }
      if (init?.body) {
        const body = JSON.parse(String(init.body));
        writes.push(body);
        if (body.expectedVersion !== project.version) {
          return Response.json(
            { error: { code: 'E_CONFLICT', message: 'Project changed' } },
            { status: 409 }
          );
        }
        project.version = 'b'.repeat(64);
        project.providerOverrides = body.providerOverrides;
      }
      return Response.json(project);
    };
    try {
      await userEvent.click(canvas.getByRole('button'));
      await canvas.findAllByRole('option', { name: 'Demo' });
      for (const select of canvas.getAllByRole('combobox')) {
        await userEvent.selectOptions(select, 'demo');
      }
      const [first, second] = canvas.getAllByRole('button', {
        name: 'Save project overrides',
      });
      const [ci] = await canvas.findAllByRole('checkbox');
      await userEvent.click(ci);
      await userEvent.click(first);
      await userEvent.click(
        canvas.getByRole('button', { name: 'Close first editor' })
      );
      const retries = canvas.getByRole('spinbutton');
      await userEvent.clear(retries);
      await userEvent.type(retries, '3');
      await userEvent.click(second);
      await expect(writes[1]).toMatchObject({
        expectedVersion: original,
        providerOverrides: { mergeQueue: { maxRetries: 3 } },
      });
      await expect(project.providerOverrides).toEqual({
        claude: 'opus',
        mergeQueue: { waitForRequiredCI: true },
      });
    } finally {
      globalThis.fetch = real;
    }
  },
};
