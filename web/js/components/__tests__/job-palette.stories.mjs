import {
  expect,
  mocked,
  spyOn,
  userEvent,
  waitFor,
  within,
} from 'storybook/test';

import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { JobPalette } from '../job-palette.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

/** @type {Meta<typeof JobPalette>} */
export default {
  title: 'Data/JobPalette',
  component: JobPalette,
  render: () => html`<${JobPalette} />`,
};

const now = Date.now();

/** @returns {string[]} What was searched for so far */
const searches = () =>
  mocked(api.get)
    .mock.calls.map(([path]) => path.split('&q=')[1])
    .filter(q => q !== undefined);

/** @type {StoryObj<typeof JobPalette>} */
export const SameTitle = {
  beforeEach: () => {
    const title = 'Verify the deployment of the checkout service to staging';
    const same = {
      id: 'j_demo',
      projectId: 'web',
      provider: 'codex',
      title,
      state: 'succeeded',
      createdAt: now,
      priority: 0,
      attempts: 1,
      maxAttempts: 1,
    };
    const get = spyOn(api, 'get').mockImplementation(async path =>
      path === '/projects'
        ? {
            projects: [
              { id: 'web', name: 'acme-web' },
              { id: 'api', name: 'acme-api' },
            ],
          }
        : {
            jobs: [
              { ...same, createdAt: now - 300000 },
              {
                ...same,
                id: 'j_other',
                projectId: 'api',
                state: 'failed',
                createdAt: now - 10800000,
                finishedAt: now - 7500000,
              },
              { ...same, id: 'j_short', title: 'Build', projectId: 'api' },
            ],
          }
    );
    return () => get.mockRestore();
  },
  play: async ({ canvas }) => {
    // The shortcut works once the page has settled.
    const dialog = await waitFor(() => {
      window.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'k', ctrlKey: true })
      );
      return canvas.getByRole('dialog', { name: 'Run again' });
    });
    const search = within(dialog).getByRole('searchbox');
    await expect(search).toHaveFocus();
    const [first, second] = await within(dialog).findAllByRole('link', {
      name: /^Verify the deployment/,
    });
    await expect(first).toHaveAttribute('href', '#/jobs/j_demo');
    await expect(second).toHaveAttribute('href', '#/jobs/j_other');
    await within(dialog).findByText(/acme-web/);
    const result = within(/** @type {HTMLElement} */ (second.parentElement));
    const clock = result.getByText('2h ago');
    await expect(clock).toHaveAccessibleDescription(/Failed · /);
    await expect(result.getByText('P2')).toBeVisible();
    await expect(search).toHaveFocus();
    await expect(dialog.scrollWidth).toBeLessThanOrEqual(dialog.clientWidth);
    await expect(searches()).toEqual(['']);
    await userEvent.keyboard('build');
    await waitFor(() => expect(searches()).toEqual(['', 'build']));
    first.addEventListener('click', event => event.preventDefault());
    await userEvent.click(first);
    await waitFor(() => expect(canvas.queryByRole('dialog')).toBeNull());
  },
};
