import { expect, spyOn } from 'storybook/test';

import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { PrimaryPage } from '../../pages/primary.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

const minute = 60_000;

const copy = {
  projects: [
    { id: 'p_1', name: 'website' },
    { id: 'p_2', name: 'a-project-with-quite-a-long-name' },
  ],
  jobs: [
    {
      id: 'j_1',
      projectId: 'p_1',
      title: 'Keep the menu open while its page loads',
      kind: 'work',
      state: 'running',
      priority: 10,
      startedAt: Date.now() - 4 * minute,
      here: true,
    },
    {
      id: 'j_2',
      projectId: 'p_2',
      kind: 'review',
      state: 'queued',
      priority: 0,
    },
    {
      id: 'j_3',
      projectId: 'p_2',
      title: `Explain why ${'averyveryveryverylongword'.repeat(3)} fails`,
      kind: 'work',
      state: 'failed',
      priority: 0,
      here: true,
    },
  ],
  cut: false,
};

/** @type {Meta<typeof PrimaryPage>} */
export default {
  title: 'Pages/Primary',
  component: PrimaryPage,
  parameters: { layout: 'fullscreen' },
  decorators: [story => html`<div class="main">${story()}</div>`],
  args: {
    view: {
      primary: 'https://vespiary.example.org/',
      answeredAt: Date.now() - minute,
      stale: false,
      copy,
    },
  },
  beforeEach: ({ args }) => {
    const { view } = /** @type {{ view: unknown }} */ (args);
    const get = spyOn(api, 'get').mockImplementation(async () => view);

    return () => get.mockRestore();
  },
};

/** What the primary sent a minute ago, with a job that only waits.
 *
 * @type {StoryObj<typeof PrimaryPage>}
 */
export const Current = {
  play: async ({ canvas }) => {
    const waiting = await canvas.findByText('Review job, title not sent');
    await expect(waiting).toBeVisible();
    await expect(canvas.getByText(/From the primary, as of/)).toBeVisible();
    await expect(canvas.queryByRole('link')).toBeNull();
    await expect(
      canvas.queryByRole('button', { name: /cancel|retry/i })
    ).toBeNull();
  },
};

/** The primary is away, and the list was too long.
 *
 * @type {StoryObj<typeof PrimaryPage>}
 */
export const Silent = {
  args: {
    view: {
      primary: 'https://vespiary.example.org/',
      answeredAt: Date.now() - 42 * minute,
      stale: true,
      copy: { ...copy, cut: true },
    },
  },
  play: async ({ canvas }) => {
    const notice = await canvas.findByText(/has not answered since/);
    await expect(notice).toBeVisible();
    await expect(canvas.getByText(/Some jobs are left out/)).toBeVisible();
  },
};

/** A node that has not heard from its primary yet.
 *
 * @type {StoryObj<typeof PrimaryPage>}
 */
export const Nothing = {
  args: {
    view: {
      primary: 'https://vespiary.example.org/',
      answeredAt: null,
      stale: false,
      copy: null,
    },
  },
  play: async ({ canvas }) => {
    const title = await canvas.findByText('Nothing from the primary yet');
    await expect(title).toBeVisible();
  },
};
