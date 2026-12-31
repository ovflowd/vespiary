import { useState } from 'preact/hooks';
import { expect, userEvent, waitFor, within } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { mergeEntries, pending } from '../../lib/merge-queue.mjs';
import { MergeList } from '../../pages/queue/merge-panel.mjs';
import { MergeProjects } from '../../pages/settings/merge-project.mjs';
import { ConfirmHost } from '../dialog.mjs';
import { MergeBadge } from '../merge-badge.mjs';
import { Tabs, TabPanel } from '../tabs.mjs';
import { Badge } from '../ui/badge.mjs';
import { StateBadge } from '../ui/state-badge.mjs';
import { openQueue } from './merge-fixtures.mjs';
import { policySettings } from './policy-settings.mjs';

/** @import { VNode } from 'preact' */
/** @import { StoryObj } from '@storybook/preact-vite' */

export default {
  title: 'Pages/MergeQueue',
  component: MergeBadge,
  subcomponents: { MergeList, StateBadge },
  beforeEach: (/** @type {{canvasElement:HTMLElement}} */ { canvasElement }) =>
    openQueue(canvasElement, entries),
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
  'superseded',
].map((state, i) => ({
  title:
    [
      'Polish job filters',
      'Add a branch selector',
      'Update docs',
      'Show build times',
    ][i] ?? 'Refresh dashboard navigation',
  category:
    new Map([
      ['landed', 'Retired'],
      ['superseded', 'Retired'],
      ['failed', 'Failed'],
      ['waiting', 'Waiting'],
    ]).get(state) ?? 'Landing',
  status:
    new Map([
      [3, 'landing: j_work_3'],
      [4, 'queued behind 1'],
      [5, 'queued behind 2'],
      [0, 'In progress · rebasing'],
    ]).get(i) ?? '',
  queuedBehind: state === 'waiting' ? i - 3 : 0,
  leader: /** @type {string|undefined} */ (undefined),
  stackedOn: /** @type {string|undefined} */ (undefined),
  batchWith: /** @type {string[]} */ ([]),
  gate: /** @type {object|undefined} */ (undefined),
  tries: /** @type {object|undefined} */ (undefined),
  work: /** @type {object|undefined} */ (undefined),
  repair:
    i === 0
      ? {
          stage: 'reviewing',
          attempts: [
            {
              target: 'codex:mini',
              status: 'proposed',
              tokens: 610,
              duration: 1540,
            },
          ],
          report: { diff: '+ Combined list entries' },
        }
      : undefined,
  reviewedAt: Date.now() - 600000,
  parentId: i === 1 ? 'j_parent' : undefined,
  verdict: 'APPROVED',
  id: `j_work_${i}`,
  review: `j_review_${i}`,
  state,
  head: 'e17ca239'.repeat(5),
  base: 'bd72091a',
  candidate: i > 1 && state !== 'superseded' ? '26dab488' : undefined,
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
  landingLock: { owner: 'worker' },
  checks: [['npm', 'test']],
  entries,
  requireSignature: true,
};

/**
 * @param {typeof lane & {paused?:boolean,pauseReason?:string}} queue - Sample project
 * @returns {VNode} Markup for “Queue views”.
 */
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
/** @type {StoryObj} */
export const Several = {
  render: () => panel(lane),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByText('Landing · worker')).toBeVisible();
    await expect(canvas.getByText('Behind 1 other entry')).toBeVisible();
    const verdicts = canvas.getAllByText('Review: Approved', {
      selector: '.badge',
    });
    for (const badge of verdicts) {
      await expect(getComputedStyle(badge).textTransform).not.toBe('uppercase');
    }
    const [title] = canvas.getAllByText('Refresh dashboard navigation');
    const card = title.closest('.merge-lane');
    const cell = title.closest('th');
    if (!(card instanceof HTMLElement) || !cell) {
      throw new Error('Missing work cell');
    }
    const heading = card.querySelector('.merge-toolbar h2');
    const badge = card.querySelector('.merge-toolbar .badge');
    if (!heading || !badge) {
      throw new Error('Missing merge queue header');
    }
    // The status starts its own line, at the same inset as the name.
    const [name, status] = [heading, badge].map(e => e.getBoundingClientRect());
    await expect(Math.abs(status.left - name.left)).toBeLessThan(1);
    await expect(status.top).toBeGreaterThanOrEqual(name.bottom);
    const narrow = matchMedia('(width < 720px)').matches;
    const original = card.style.width;
    try {
      const widths = narrow ? [320, 390] : [720, 820, 940];
      for (const width of widths) {
        card.style.width = `${width}px`;
        if (narrow) {
          const pause = canvas.getByRole('button', { name: 'Pause' });
          const gear = canvas.getByRole('link', {
            name: 'Merge queue settings',
          });
          const headingBottom = heading.getBoundingClientRect().bottom;
          const gearRect = gear.getBoundingClientRect();
          await expect(pause.getBoundingClientRect().top).toBeLessThan(
            headingBottom
          );
          await expect(gearRect.top).toBeLessThan(headingBottom);
          const inset = card.getBoundingClientRect().right - gearRect.right;
          await expect(inset).toBeGreaterThanOrEqual(0);
          await expect(inset).toBeLessThan(24);
        }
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
/** @type {StoryObj} */
export const Paused = {
  render: () =>
    panel({ ...lane, paused: true, pauseReason: 'Base checks failed' }),
  play: async ({ canvasElement }) => {
    const badge = within(canvasElement).getByText('Paused');
    await expect(badge).toHaveTextContent('Paused, Base checks failed');
  },
};
/** @type {StoryObj} */
export const Rebasing = {
  play: async ({ canvasElement }) => {
    const view = within(canvasElement);
    await userEvent.click(
      view.getByRole('button', { name: /^Conflict repair/ })
    );
    const dialog = within(view.getByRole('dialog'));
    await expect(dialog.getByText(/610 tokens/)).toBeVisible();
    await expect(dialog.getByText(/Combined list entries/)).toBeVisible();
  },
  render: () => panel({ ...lane, entries: [entries[0]] }),
};
const members = ['Polish job filters', 'Show build times', 'Update docs'].map(
  (title, i, all) => ({
    ...entries[1],
    id: `j_batch_${i}`,
    title,
    parentId: undefined,
    leader: i ? 'j_batch_0' : undefined,
    stackedOn: i ? `j_batch_${i - 1}` : undefined,
    batchWith: all.map((_, n) => `j_batch_${n}`).filter((_, n) => n !== i),
    status: `In progress · checking · batch ${i + 1} of ${all.length}`,
  })
);
/** @type {StoryObj} */
export const Batch = {
  play: async ({ canvasElement }) => {
    const view = within(canvasElement);
    await expect(view.getAllByText('Lands with 2 others')).toHaveLength(3);
    // Members are under test, so none of them counts as waiting.
    await expect(
      view.getAllByText('Checking', { selector: '.badge' })
    ).toHaveLength(3);
    await expect(view.getAllByText('Running checks')).toHaveLength(3);
  },
  render: () => panel({ ...lane, entries: members }),
};
/** @type {StoryObj} */
export const CheckRepair = {
  play: async ({ canvasElement }) => {
    const view = within(canvasElement);
    await expect(view.getByText('Try 1 of 2')).toBeVisible();
    await expect(
      view.getByRole('link', { name: 'Repair review running, 4 min' })
    ).toHaveAttribute('href', expect.stringContaining('j_repair_review'));
    await expect(
      view.getByText('Repairing', { selector: '.badge' })
    ).toBeVisible();
    await expect(view.getByText('New failures in checks 1')).toBeVisible();
    await userEvent.click(
      view.getByRole('button', { name: /^Actions for Add a branch/ })
    );
    await expect(
      view.getByRole('link', { name: 'Repair review' })
    ).toHaveAttribute('href', expect.stringContaining('j_repair_review'));
  },
  render: () =>
    panel({
      ...lane,
      entries: [
        {
          ...entries[1],
          parentId: undefined,
          state: 'repairing',
          status: 'In progress · reviewing a check repair',
          tries: { used: 1, limit: 2 },
          work: {
            kind: 'repairReview',
            job: 'j_repair_review',
            state: 'running',
            text: 'Repair review running',
            since: Date.now() - 270000,
          },
          gate: {
            stage: 'reviewing',
            attempts: 1,
            limit: 2,
            failure: 'New failures in checks 1',
            job: 'j_repair',
            review: 'j_repair_review',
          },
        },
        { ...entries[4], queuedBehind: 0, status: 'Next up' },
      ],
    }),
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

/** @type {StoryObj} */
export const Selection = {
  render: () => panel(lane),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await canvas.findByRole('button', { name: 'Select' });
    await userEvent.click(canvas.getByRole('button', { name: 'Select' }));
    await userEvent.click(
      canvas.getByLabelText('Select all entries on this page')
    );
    await expect(canvas.getByText('5 selected')).toBeVisible();
    await userEvent.click(canvas.getByRole('button', { name: 'Actions' }));
    await expect(
      canvas.getByRole('menuitem', {
        name: /Raise priority/,
      })
    ).toBeVisible();
    await userEvent.keyboard('{Escape}');
    await waitFor(() =>
      expect(
        canvas.queryByRole('menuitem', { name: /Raise priority/ })
      ).toBeNull()
    );
    await userEvent.click(canvas.getByRole('button', { name: /History/ }));
    await canvas.findByRole('table', { name: /History for Dashboard/ });
    const commit = await canvas.findByRole('link', { name: '26dab48' });
    await expect(commit).toBeVisible();
  },
};

/** @type {StoryObj} */
export const FilterOnMount = {
  render: () => {
    const [open, show] = useState(false);
    return open
      ? panel(lane)
      : html`<button onClick=${() => show(true)}>Open queue</button>`;
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    canvas.getByRole('button', { name: 'Open queue' }).click();
    // Rendering takes a microtask, while effects wait for the next frame.
    await Promise.resolve();
    canvas.getByRole('button', { name: /History/ }).click();
    // An effect left over from mounting must not restore the default filter.
    const commits = await canvas.findAllByText('26dab48');
    await expect(commits.length).toBeGreaterThan(0);
    await expect(
      canvas.getByRole('button', { name: /History/ })
    ).toHaveAttribute('aria-pressed', 'true');
  },
};

/** @type {StoryObj} */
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
    const writes = /** @type {any[]} */ ([]);
    globalThis.fetch = async (input, init) => {
      const path = new URL(String(input), location.href).pathname;
      if (path.endsWith('/projects')) {
        return Response.json({ projects: [project] });
      }
      if (path.includes('/settings/')) {
        return policySettings(path) ?? Response.json({});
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
      await waitFor(() =>
        expect(canvas.getAllByRole('option', { name: 'Demo' })).toHaveLength(2)
      );
      for (const select of canvas.getAllByRole('combobox')) {
        await userEvent.selectOptions(select, 'demo');
      }
      const [first, second] = canvas.getAllByRole('button', {
        name: 'Save',
      });
      const [ci] = await canvas.findAllByRole('switch', {
        name: /Wait for the Git host/,
      });
      await userEvent.click(ci);
      await userEvent.click(first);
      await userEvent.click(
        canvas.getByRole('button', { name: 'Close first editor' })
      );
      await userEvent.click(
        canvas.getByRole('button', { name: 'Change Most retries' })
      );
      const retries = canvas.getByRole('spinbutton', {
        name: 'Most retries',
      });
      await userEvent.clear(retries);
      await userEvent.type(retries, '4');
      await userEvent.click(second);
      await expect(writes[1]).toMatchObject({
        expectedVersion: original,
        providerOverrides: { mergeQueue: { maxRetries: 4 } },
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

/**
 * A refreshed queue without the removed entry.
 * @returns {VNode} Markup for the merge list.
 */
function LongQueue() {
  const [rows, setRows] = useState(() =>
    Array.from({ length: 36 }, (_, i) => ({
      ...entries[2],
      id: `entry_${i}`,
      title: `Entry ${i}`,
    }))
  );
  const resource = {
    data: [{ ...lane, entries: rows }],
    reload: async () => setRows(rows.filter(row => row.id !== 'entry_17')),
  };
  return html`<${MergeList} resource=${resource} /><${ConfirmHost} />`;
}

/** @type {StoryObj} */
export const RemoveInPlace = {
  render: () => html`<${LongQueue} />`,
  beforeEach: () => {
    const real = globalThis.fetch;
    globalThis.fetch = async () => Response.json({});
    return () => {
      globalThis.fetch = real;
    };
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const row = canvas.getByText('Entry 17').closest('tr');
    const next = canvas.getByText('Entry 18').closest('tr');
    if (!row || !next) {
      throw new Error('Missing entries');
    }
    row.scrollIntoView({ block: 'center' });
    const top = window.scrollY;
    await expect(top).toBeGreaterThan(0);
    await userEvent.click(
      within(row).getByRole('button', { name: 'Remove Entry 17' })
    );
    const dialog = await canvas.findByRole('alertdialog');
    await userEvent.click(
      within(dialog).getByRole('button', { name: 'Remove' })
    );
    await waitFor(() => expect(row).not.toBeInTheDocument());
    await expect(next.contains(document.activeElement)).toBe(true);
    await expect(window.scrollY).toBe(top);
  },
};
