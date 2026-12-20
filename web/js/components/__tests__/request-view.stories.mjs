import { expect, fn, userEvent, within } from 'storybook/test';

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
    onReopen: fn(async () => {}),
    onReplied: () => {},
  },
  render: args => html`<${RequestView} ...${args} />`,
};

/** @type {StoryObj<typeof RequestView>} */
export const Open = {
  args: {
    data: {
      ...OPEN,
      text: `${OPEN.text} [Queue](/#/queue)`,
      replies: [{ ...OPEN.replies[0], text: '[Jobs](#/jobs)' }],
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByRole('textbox', { name: 'Reply' })).toBeVisible();
    await expect(
      canvas.getByRole('button', { name: 'Send reply' })
    ).toBeVisible();
    await expect(
      canvas.getByRole('checkbox', { name: 'Close the request' })
    ).toBeInTheDocument();
    await expect(canvas.getByRole('button', { name: 'Close' })).toBeVisible();
    for (const name of ['Queue', 'Jobs']) {
      await expect(canvas.getByRole('link', { name })).toHaveAttribute(
        'target',
        '_blank'
      );
    }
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
  play: async ({ canvasElement, args }) => {
    const canvas = within(canvasElement);
    await expect(
      canvas.queryByRole('checkbox', { name: 'Close the request' })
    ).toBeNull();
    await expect(canvas.getByRole('button', { name: 'Reopen' })).toBeVisible();
    await expect(canvas.getAllByText('orchestrator')[1]).toBeVisible();
    await expect(canvas.getByText(/Reopen it to reply/)).toBeVisible();
    await expect(canvas.queryByRole('textbox', { name: 'Reply' })).toBeNull();
    await expect(
      canvas.queryByRole('button', { name: 'Send reply' })
    ).toBeNull();
    await userEvent.click(canvas.getByRole('button', { name: 'Reopen' }));
    await expect(args.onReopen).toHaveBeenCalledOnce();
  },
};

/**
 * @param {'group' | 'dm'} chatKind - Where the reply will be delivered
 * @returns {StoryObj<typeof RequestView>} Chat request from a verified person
 */
const replyAudience = chatKind => ({
  args: { data: { ...OPEN, personId: 'person_story', chatKind } },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByRole('textbox', { name: 'Reply' })).toBeVisible();
    const sender = canvas.getByRole('link', { name: 'Claudio' });
    await expect(sender).toBeVisible();
    const from = canvas.getByText(`via chat (${chatKind})`, { exact: false });
    await expect(from).toBeVisible();
    await expect(from).toContainElement(sender);
  },
});

export const GroupReply = { ...replyAudience('group') };
export const DirectReply = { ...replyAudience('dm') };
