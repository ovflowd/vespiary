import { useState } from 'preact/hooks';
import { expect, fn, userEvent, waitFor, within } from 'storybook/test';

import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { authState, refreshAuth, signOut } from '../../lib/session.mjs';
import { RequestView } from '../../pages/requests/request-detail.mjs';

/** @import * as RequestDetailModule from '../../pages/requests/request-detail.mjs' */
/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

const MINUTE = 60_000;

/**
 * Queries anew after a draft restores or the request switches.
 * @param {ReturnType<typeof within>} canvas - The story canvas
 * @returns {{editor: () => HTMLElement, close: () => HTMLElement}} The reply editor and close-checkbox queries
 */
const replyControls = canvas => ({
  editor: () => canvas.getByRole('textbox', { name: 'Reply' }),
  close: () => canvas.getByRole('checkbox', { name: 'Close the request' }),
});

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

/**
 * Check the rendered gaps, including any margins inherited from card styles.
 * @param {HTMLElement} root - Story canvas
 */
const checkSpacing = async root => {
  const rem = Number.parseFloat(
    getComputedStyle(document.documentElement).fontSize
  );
  /**
   * @param {string} selector - Part of the request
   * @returns {DOMRect} The bounding box of the requested part of the request card.
   */
  const box = selector =>
    /** @type {HTMLElement} */ (
      root.querySelector(selector)
    ).getBoundingClientRect();
  const heading = box('.request-thread > h3');
  const replies = box('.request-replies');
  const footer = box('.detail-footer');
  await expect(
    heading.top - box('.request-thread > .markdown').bottom
  ).toBeCloseTo(rem, 1);
  await expect(replies.top - heading.bottom).toBeCloseTo(rem, 1);
  await expect(footer.top - replies.bottom).toBeCloseTo(1.25 * rem, 1);
  await expect(
    box('.request-detail').bottom - footer.bottom
  ).toBeGreaterThanOrEqual(rem);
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
    await checkSpacing(canvasElement);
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
export const ReplyDraftNavigation = {
  render: args => {
    const [other, setOther] = useState(false);
    const data = other
      ? { ...args.data, id: 'r_other', title: 'Another request' }
      : { ...args.data, id: 'r_draft' };
    return html`<button onClick=${() => setOther(!other)}>
        Switch request
      </button>
      <${RequestView} ...${args} data=${data} />`;
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const { editor, close } = replyControls(canvas);
    const switchRequest = () =>
      userEvent.click(canvas.getByRole('button', { name: 'Switch request' }));
    const send = () =>
      userEvent.click(canvas.getByRole('button', { name: 'Send reply' }));
    const post = api.post;
    api.post = fn()
      .mockRejectedValueOnce(new Error('Delivery unavailable'))
      .mockResolvedValueOnce({});
    try {
      await userEvent.type(editor(), 'Unsent reply');
      await userEvent.click(close());
      await switchRequest();
      await waitFor(() => expect(editor()).toHaveValue(''));
      await expect(close()).not.toBeChecked();
      await switchRequest();
      await waitFor(() => expect(editor()).toHaveValue('Unsent reply'));
      await expect(close()).toBeChecked();
      await send();
      await waitFor(() => expect(editor()).toBeEnabled());
      await switchRequest();
      await switchRequest();
      await waitFor(() => expect(editor()).toHaveValue('Unsent reply'));
      await send();
      await waitFor(() => expect(editor()).toHaveValue(''));
      await switchRequest();
      await switchRequest();
      await waitFor(() => expect(editor()).toHaveValue(''));
      await expect(close()).not.toBeChecked();
    } finally {
      api.post = post;
    }
  },
};

/** @type {StoryObj<typeof RequestView>} */
export const ReplyDraftReload = {
  args: { data: { ...OPEN, id: 'r_reload' } },
  render: args => {
    const [View, setView] = useState(() => RequestView);
    return html`<button
        onClick=${async () => {
          const path = '../../pages/requests/request-detail.mjs';
          const url = new URL(path, import.meta.url);
          url.searchParams.set('reload', String(performance.now()));
          /** @type {typeof RequestDetailModule} */
          const fresh = await import(/* @vite-ignore */ url.href);
          setView(() => fresh.RequestView);
        }}
      >
        Reload editor
      </button>
      <${View} ...${args} />`;
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const { editor, close } = replyControls(canvas);
    const reload = async () => {
      const previous = canvas.queryByRole('textbox', { name: 'Reply' });
      await userEvent.click(
        canvas.getByRole('button', { name: 'Reload editor' })
      );
      await waitFor(() => expect(editor()).not.toBe(previous));
    };
    const previous = authState.peek();
    const get = api.get;
    const post = api.post;
    const expired = {
      ...previous,
      authenticated: false,
      user: null,
      session: null,
    };
    const getState = fn().mockResolvedValue(previous);
    api.get = getState;
    api.post = fn().mockResolvedValue({});
    try {
      await userEvent.type(editor(), 'Survives reload');
      await userEvent.click(close());
      await reload();
      await waitFor(() => expect(editor()).toHaveValue('Survives reload'));
      await expect(close()).toBeChecked();
      getState.mockResolvedValueOnce(expired);
      await refreshAuth();
      await expect(authState.value?.authenticated).toBe(false);
      getState.mockResolvedValueOnce({
        ...previous,
        user: {
          ...previous?.user,
          actor: 'passkey:another',
          person: { id: 'person_another', name: 'Another reader' },
        },
      });
      await refreshAuth();
      await reload();
      await waitFor(() => expect(editor()).toHaveValue(''));
      await expect(close()).not.toBeChecked();
      await refreshAuth();
      await reload();
      await waitFor(() => expect(editor()).toHaveValue('Survives reload'));
      await expect(close()).toBeChecked();
      await userEvent.click(canvas.getByRole('button', { name: 'Send reply' }));
      await waitFor(() => expect(editor()).toHaveValue(''));
      await reload();
      await waitFor(() => expect(editor()).toHaveValue(''));
      await expect(close()).not.toBeChecked();
      await userEvent.type(editor(), 'Discard on sign-out');
      await userEvent.click(close());
      getState.mockResolvedValueOnce(expired);
      await signOut();
      await refreshAuth();
      await reload();
      await waitFor(() => expect(editor()).toHaveValue(''));
      await expect(close()).not.toBeChecked();
    } finally {
      api.get = get;
      api.post = post;
      authState.value = previous;
    }
  },
};

/** @type {StoryObj<typeof RequestView>} */
export const ClosingReply = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const post = api.post;
    const pending = Promise.withResolvers();
    api.post = fn(() => pending.promise);
    try {
      const editor = canvas.getByRole('textbox', { name: 'Reply' });
      const close = canvas.getByRole('checkbox', { name: 'Close the request' });
      await userEvent.type(editor, 'Use main');
      await userEvent.click(close);
      await userEvent.click(canvas.getByRole('button', { name: 'Send reply' }));
      await expect(api.post).toHaveBeenCalledWith(
        `/requests/${OPEN.id}/reply`,
        {
          text: 'Use main',
          close: true,
        }
      );
      await expect(editor).toBeDisabled();
      await expect(close).toBeDisabled();
      pending.resolve({});
      await waitFor(() => expect(editor).toBeEnabled());
    } finally {
      pending.resolve({});
      api.post = post;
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
    await checkSpacing(canvasElement);
    const canvas = within(canvasElement);
    await expect(
      canvas.queryByRole('checkbox', { name: 'Close the request' })
    ).toBeNull();
    await expect(canvas.getByRole('button', { name: 'Reopen' })).toBeVisible();
    await expect(canvas.getAllByText('the orchestrator')[1]).toBeVisible();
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
    const via = canvas.getByText(
      chatKind === 'dm' ? /via a direct message/ : /via a group chat/
    );
    await expect(via.parentElement).toContainElement(sender);
  },
});

export const GroupReply = { ...replyAudience('group') };
export const DirectReply = { ...replyAudience('dm') };

/** @type {StoryObj<typeof RequestView>} */
export const Empty = {
  args: { data: { ...OPEN, replies: [] } },
  play: async ({ canvas }) => {
    await expect(canvas.getByText('No replies yet.')).toBeVisible();
  },
};

/** @type {StoryObj<typeof RequestView>} */
export const Obsolete = {
  args: {
    data: {
      ...OPEN,
      status: 'closed',
      closeReason: 'obsolete',
      closedAt: Date.now(),
    },
  },
  play: async ({ canvas }) => {
    await expect(canvas.queryByRole('button', { name: 'Reopen' })).toBeNull();
    await expect(canvas.queryByRole('textbox')).toBeNull();
  },
};

/** @type {StoryObj<typeof RequestView>} */
export const LongReply = {
  args: {
    data: {
      ...OPEN,
      replies: [
        ...OPEN.replies,
        {
          ...OPEN.replies[0],
          id: 'rp_2',
          text:
            'The preview includes the following changes. '.repeat(30) +
            'docs/'.repeat(70),
        },
      ],
    },
  },
  play: async ({ canvasElement }) => {
    const thread = /** @type {HTMLElement} */ (
      canvasElement.querySelector('.request-thread')
    );
    const [first, second] = thread.querySelectorAll('.request-replies > li');
    const rem = Number.parseFloat(
      getComputedStyle(document.documentElement).fontSize
    );
    await expect(
      second.getBoundingClientRect().top - first.getBoundingClientRect().bottom
    ).toBeCloseTo(0.75 * rem, 1);
    await expect(thread.scrollWidth).toBeLessThanOrEqual(thread.clientWidth);
  },
};
