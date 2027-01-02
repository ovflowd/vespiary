import { expect, spyOn, userEvent, waitFor } from 'storybook/test';

import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { location, navigate } from '../../lib/router.mjs';
import { QueuePage } from '../../pages/queue.mjs';
import { main } from './card-spacing.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

/** @type {Meta<typeof QueuePage>} */
export default {
  title: 'Pages/Queue',
  component: QueuePage,
  decorators: [main],
  beforeEach: ({ parameters }) => {
    const previous = location.value;
    const url = window.location.href;
    navigate('/queue', { replace: true });
    const get = spyOn(api, 'get').mockImplementation(async path => {
      if (path === '/projects') {
        return { projects: [{ id: 'demo', name: 'Demo' }] };
      }
      if (path.startsWith('/queue?') || path.startsWith('/jobs?')) {
        const jobs = parameters.parkedJobs ?? [];
        return { jobs, total: jobs.length, waiting: 0 };
      }
      throw new Error(`Unexpected request: ${path}`);
    });
    return () => {
      get.mockRestore();
      window.history.replaceState(null, '', url);
      location.value = previous;
    };
  },
};

/** @type {StoryObj<typeof QueuePage>} */
export const StableTabs = {
  play: async ({ canvas }) => {
    await canvas.findByText('The queue is empty');
    const tabs = canvas.getByRole('tablist', { name: 'Queue views' });
    const top = tabs.getBoundingClientRect().top;
    const title = canvas.getByRole('heading', { name: 'Queue', level: 1 });
    const header = title.closest('header');
    const bounds = header?.getBoundingClientRect();
    await expect(
      canvas.getByRole('button', { name: 'Queue job' })
    ).toBeVisible();
    for (const [name, id] of [
      ['Merge queue', 'merge'],
      ['History', 'history'],
      ['Active', 'active'],
    ]) {
      await userEvent.click(
        canvas.getByRole('tab', { name: new RegExp(name) })
      );
      await waitFor(() =>
        expect(canvas.getByRole('tabpanel').id).toBe(`panel-${id}`)
      );
      await expect(tabs.getBoundingClientRect().top).toBe(top);
      const current = canvas.getByRole('heading', { name: 'Queue', level: 1 });
      const box = current.closest('header')?.getBoundingClientRect();
      await expect(box?.top).toBe(bounds?.top);
      await expect(box?.height).toBe(bounds?.height);
      if (id !== 'active') {
        await expect(
          canvas.queryByRole('button', { name: 'Clear queue' })
        ).toBeNull();
      }
      const enqueue = canvas.queryByRole('button', { name: 'Queue job' });
      await expect(Boolean(enqueue)).toBe(id !== 'merge');
    }
  },
};

/** @type {StoryObj<typeof QueuePage>} */
export const FilteredEmpty = {
  render: () => html`<${QueuePage} />`,
  beforeEach: () => {
    navigate('/queue?view=history&q=missing&project=demo&state=done', {
      replace: true,
    });
  },
  play: async ({ canvas }) => {
    await canvas.findByText('No finished jobs match “missing”');
    await userEvent.click(
      canvas.getByRole('button', { name: 'Reset filters' })
    );
    await canvas.findByText('No finished jobs');
    expect(location.value.query.toString()).toBe('view=history');
    await expect(canvas.getByRole('searchbox')).toHaveFocus();
  },
};

const parked = {
  state: 'parked',
  provider: 'codex',
  kind: 'agent',
  mode: 'rw',
  projectId: 'demo',
  priority: 0,
  attempts: 3,
  maxAttempts: 3,
  metadata: {},
  createdAt: Date.now() - 86400000,
};

/** @type {StoryObj<typeof QueuePage>} */
export const ParkedRetry = {
  parameters: {
    parkedJobs: [
      {
        ...parked,
        id: 'j_one',
        title: 'Review the checkout changes',
        retryPlan: { note: 'Retry considered after', at: Date.now() + 3600000 },
      },
      {
        ...parked,
        id: 'j_two',
        title: 'Fix the receipt total',
        retryPlan: {
          note: 'Vespiary tried again but the same problem kept this job parked (network failure).',
        },
      },
    ],
  },
  play: async ({ canvas }) => {
    await canvas.findByText(/Retry considered after/);
    const explanation = canvas.getByText(/Vespiary tried again/);
    await expect(explanation).toBeVisible();
    await expect(explanation.scrollWidth).toBeLessThanOrEqual(
      explanation.clientWidth
    );
  },
};
