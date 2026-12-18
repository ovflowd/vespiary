import { expect, within } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { RequestView } from '../../pages/requests/request-detail.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

const MINUTE = 60_000;

/** An open request as GET /requests/:id returns it. */
const OPEN = {
  id: 'r_01ma29xsncq7zacrbqwq90',
  title: 'Can you deploy the docs with the new theme?',
  text: 'Can you deploy the docs with the new theme? The preview looked fine.',
  source: 'chat',
  chatKind: 'dm',
  fromLabel: 'Ana',
  status: 'open',
  priority: 0,
  createdAt: Date.now() - 40 * MINUTE,
  closedAt: null,
  closedBy: null,
  replies: [
    {
      id: 'rp_1',
      by: 'orchestrator',
      at: Date.now() - 30 * MINUTE,
      deliveredAt: Date.now() - 30 * MINUTE,
      text: 'Queued a docs build, I will tell you when it is live.',
    },
  ],
};

/** @type {Meta<typeof RequestView>} */
export default {
  title: 'Pages/Request',
  component: RequestView,
  args: {
    data: OPEN,
    onClose: async () => {},
    onReopen: async () => {},
    onReplied: () => {},
  },
  render: args => html`<${RequestView} ...${args} />`,
};

/** @type {StoryObj<typeof RequestView>} */
export const Open = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(
      canvas.getByRole('checkbox', { name: 'Close the request' })
    ).toBeInTheDocument();
    await expect(canvas.getByRole('button', { name: 'Close' })).toBeVisible();
  },
};

/** @type {StoryObj<typeof RequestView>} */
export const Closed = {
  args: {
    data: {
      ...OPEN,
      status: 'closed',
      closedAt: Date.now() - 20 * MINUTE,
      closedBy: 'orchestrator',
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(
      canvas.queryByRole('checkbox', { name: 'Close the request' })
    ).toBeNull();
    await expect(canvas.getByRole('button', { name: 'Reopen' })).toBeVisible();
    await expect(canvas.getByText(/Closed by orchestrator/)).toBeVisible();
    await expect(
      canvas.getByText(/stays closed unless you reopen it/)
    ).toBeInTheDocument();
  },
};
