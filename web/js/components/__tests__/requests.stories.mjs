import { expect, spyOn, userEvent, waitFor, within } from 'storybook/test';

import { api, onUnauthenticated } from '../../lib/api.mjs';
import {
  chatDraft,
  chatMessages,
  chatOpen,
  chatSending,
} from '../../lib/chat/state.mjs';
import { html } from '../../lib/html.mjs';
import { connectLive, disconnectLive } from '../../lib/live.mjs';
import { composerKey, requestDraft } from '../../lib/request-drafts.mjs';
import { location as route, navigate } from '../../lib/router.mjs';
import { authState, refreshAuth, signOut } from '../../lib/session.mjs';
import { status } from '../../lib/status.mjs';
import { RequestsPage, RequestList } from '../../pages/requests.mjs';
import { ReplyForm } from '../../pages/requests/request-detail.mjs';
import { ChatDock } from '../chat/panel.mjs';
import { expectAttached } from './attached-pager.mjs';
import styles from './requests.module.css';

/** @import { VNode } from 'preact' */
/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

const now = Date.now();
const items = ['blocker', 'approval', 'question', 'info'].map((kind, i) => ({
  id: `r_${kind}`,
  kind,
  fromLabel: 'Worker',
  source: 'mcp',
  status: 'open',
  waitingOn: kind === 'approval' ? 'human' : 'agent',
  title: [
    'Missing dependency',
    'Publish build',
    'Where are the logs?',
    'Build completed',
  ][i],
  text: 'Review the build for the release branch.',
  createdAt: now,
  updatedAt: now - 7 * 60000,
  approvalRef: kind === 'approval' ? 'YZ45' : null,
}));

/**
 * @param {any[]} requests - Rows returned by the daemon
 * @param {string} group - Queue selected on entry
 * @param {number} [behind] - Requests that survived a wake
 * @returns {() => () => void} A story setup callback that supplies the retained requests and returns cleanup.
 */
const fixtures =
  (requests, group = 'waiting', behind = 0) =>
  () => {
    const priorStatus = status.value;
    status.value = /** @type {any} */ ({
      requests: { behind },
      node: { leader: true },
      chat: { enabled: true },
    });
    const priorRoute = route.value;
    const priorUrl = location.href;
    navigate(`/requests?group=${group}`, { replace: true });

    const real = globalThis.fetch;
    globalThis.fetch = async input => {
      const url = new URL(String(input), location.href);
      const path = url.pathname.split('/api/v1/')[1];
      if (!path) {
        return real(input);
      }
      if (path === 'jobs/j_demo') {
        return Response.json({ title: 'Fix license list' });
      }
      if (path === 'requests') {
        const queues = {
          waiting: requests.filter(row => row.waitingOn !== 'none'),
          human: requests.filter(row => row.waitingOn === 'human'),
          agent: requests.filter(row => row.waitingOn === 'agent'),
          answered: requests.filter(row =>
            ['auto', 'answered'].includes(row.closeReason)
          ),
          closed: requests.filter(
            row => row.status === 'closed' && row.closeReason === 'obsolete'
          ),
        };
        const key = /** @type {keyof typeof queues} */ (
          url.searchParams.get('group')
        );
        const matches = queues[key] ?? [];
        return Response.json({
          requests: matches.slice(
            0,
            Number(url.searchParams.get('limit')) || 50
          ),
          total: matches.length,
          groups: Object.fromEntries(
            Object.entries(queues).map(([name, rows]) => [name, rows.length])
          ),
        });
      }
      if (path.endsWith('/close')) {
        const row = requests.find(item => item.id === path.split('/')[1]);
        Object.assign(row, { status: 'closed', waitingOn: 'none' });
        return Response.json({});
      }
      if (path.startsWith('requests/')) {
        return Response.json(requests.find(row => path.endsWith(row.id)));
      }
      if (path === 'approvals/YZ45') {
        return Response.json({
          id: 'a_demo',
          ref: 'YZ45',
          kind: 'request',
          requestedBy: 'Worker',
          detail: {},
          state: 'pending',
          createdAt: now,
          expiresAt: now + 3600000,
          summary:
            'Publish the signed build? Yes — publish. No — keep private.',
        });
      }
      return Response.json({});
    };
    return () => {
      globalThis.fetch = real;
      history.replaceState(null, '', priorUrl);
      route.value = priorRoute;
      status.value = priorStatus;
    };
  };

/** @type {Meta<typeof RequestsPage>} */
export default {
  title: 'Pages/Requests',
  component: RequestsPage,
};
/** @type {StoryObj<typeof RequestsPage>} */
export const Kinds = {
  beforeEach: fixtures(items),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    for (const name of ['Blockers', 'Approvals', 'Questions', 'Information']) {
      const heading = await canvas.findByRole('heading', { name });
      await expect(heading).toBeVisible();
    }
    const first = canvas.getByText('Missing dependency').closest('a');
    first?.focus();
    await userEvent.keyboard('{ArrowDown}');
    await expect(canvas.getByText('Publish build').closest('a')).toHaveFocus();
    const waiting = canvas.getByText('Waiting for you');
    await expect(waiting).toBeVisible();
    await expect(canvas.getAllByText('Waiting for orchestrator')).toHaveLength(
      3
    );
    // One strip of filters, which fits, and rows without buttons.
    const strip = canvas.getByRole('tablist', { name: 'Request queue' });
    await expect(strip.scrollWidth).toBeLessThanOrEqual(strip.clientWidth);
    await expect(canvas.getAllByRole('tab')).toHaveLength(4);
    await expect(canvasElement.querySelector('.request-row button')).toBeNull();
    const [sender] = canvas.getAllByText('Worker');
    await expect(sender.scrollWidth).toBeLessThanOrEqual(sender.clientWidth);
    await userEvent.click(canvas.getByRole('tab', { name: 'Needs you 1' }));
    await waitFor(() =>
      expect(canvas.queryByText('Missing dependency')).toBeNull()
    );
    const publish = await canvas.findByText('Publish build');
    await expect(publish).toBeVisible();
  },
};
/** @type {StoryObj<typeof RequestsPage>} */
export const Approval = {
  args: { id: 'r_approval' },
  beforeEach: fixtures(items),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const approve = await canvas.findByRole('button', { name: /Approve/ });
    await expect(approve).toBeVisible();
    await expect(
      canvas.queryByRole('button', { name: 'Send reply' })
    ).toBeNull();
  },
};
/** @type {StoryObj<typeof RequestsPage>} */
export const AutoAnswered = {
  args: { id: 'r_question' },
  beforeEach: fixtures(
    [
      {
        ...items[2],
        status: 'closed',
        closeReason: 'auto',
        waitingOn: 'none',
        replies: [
          {
            by: 'auto-answered by Vespiary',
            at: now,
            text: 'The subject limit is 100 characters.',
          },
        ],
      },
    ],
    'answered'
  ),
  play: async ({ canvasElement }) => {
    const badge = await within(canvasElement).findAllByText(
      'Answered by Vespiary'
    );
    await expect(badge[0]).toBeVisible();
  },
};
/** @type {StoryObj<typeof RequestsPage>} */
export const Empty = {
  beforeEach: fixtures([]),
  play: async ({ canvasElement }) => {
    const empty = await within(canvasElement).findByText('No waiting requests');
    await expect(empty).toBeVisible();
  },
};

/** @type {StoryObj<typeof RequestsPage>} */
export const SeveralPages = {
  beforeEach: fixtures(
    Array.from({ length: 60 }, (_, i) => ({ ...items[2], id: `r_${i}` }))
  ),
  play: async ({ canvasElement }) => {
    await within(canvasElement).findByText('1–50 of 60');
    await expectAttached(canvasElement);
  },
};

/** Change the open thread through the shared event stream while typing.
 * @param {'request.escalated'|'request.closed'} type - Live update
 * @returns {StoryObj<typeof RequestsPage>} A reply interrupted by the daemon
 */
const interrupted = type => {
  const request = { ...items[2], id: type };
  const stream = /** @type {EventSource} */ (new EventTarget());
  stream.close = () => {};
  return {
    args: { id: request.id },
    beforeEach: () => {
      Object.assign(request, items[2], { id: type, closeReason: null });
      const restore = fixtures([request])();
      const source = spyOn(api, 'stream').mockReturnValue(stream);
      connectLive();
      return () => {
        disconnectLive();
        source.mockRestore();
        restore();
      };
    },
    play: async ({ canvasElement }) => {
      const canvas = within(canvasElement);
      const editor = await canvas.findByRole('textbox', { name: 'Reply' });
      await userEvent.type(editor, 'Keep these instructions');
      Object.assign(
        request,
        type === 'request.escalated'
          ? { kind: 'approval', approvalRef: 'YZ45', waitingOn: 'human' }
          : { status: 'closed', closeReason: 'obsolete', waitingOn: 'none' }
      );
      stream.dispatchEvent(
        new MessageEvent(type, { data: JSON.stringify({ type }) })
      );
      const draft = await canvas.findByText('Keep these instructions', {
        selector: 'pre',
      });
      await expect(draft).toBeVisible();
      await expect(
        canvas.queryByRole('button', { name: 'Send reply' })
      ).toBeNull();
      await userEvent.click(
        canvas.getByRole('button', { name: 'Discard draft' })
      );
      await expect(draft).not.toBeInTheDocument();
    },
  };
};

export const EscalatedDraft = interrupted('request.escalated');
export const ObsoleteDraft = interrupted('request.closed');

/** @type {StoryObj<typeof RequestsPage>} */
export const ReplyDuringSend = {
  args: { id: 'r_question' },
  beforeEach: fixtures(items),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const editor = await canvas.findByRole('textbox', { name: 'Reply' });
    const send = canvas.getByRole('button', { name: 'Send reply' });
    const pending = Promise.withResolvers();
    const post = spyOn(api, 'post')
      .mockRejectedValueOnce(new Error('Offline'))
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValue({});
    try {
      await userEvent.type(editor, 'First');
      await userEvent.click(send);
      await expect(editor).toHaveValue('First');
      await userEvent.click(send);
      await userEvent.type(editor, ' and second');
      pending.resolve({});
      await waitFor(() => expect(send).toBeEnabled());
      await expect(editor).toHaveValue('First and second');
      await userEvent.click(send);
      await waitFor(() => expect(editor).toHaveValue(''));
      await expect(post).toHaveBeenCalledTimes(3);
    } finally {
      post.mockRestore();
    }
  },
};

/** @type {StoryObj<typeof RequestsPage>} */
export const Closed = {
  args: { id: 'r_info' },
  beforeEach: fixtures(
    [
      {
        ...items[3],
        status: 'closed',
        closeReason: 'obsolete',
        waitingOn: 'none',
      },
    ],
    'closed'
  ),
};

/** @type {StoryObj<typeof RequestsPage>} */
export const ManyWaiting = {
  beforeEach: fixtures(
    Array.from({ length: 75 }, (_, index) => ({
      ...items[index % items.length],
      id: `r_many_${index}`,
      title: `Review request ${index + 1}`,
    }))
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const queued = await canvas.findByRole('tab', { name: 'Waiting 75' });
    await expect(queued).toHaveAttribute('aria-selected', 'true');
    const request = await canvas.findByText('Review request 1');
    await expect(request).toBeVisible();
    const strip = canvas.getByRole('tablist', { name: 'Request queue' });
    await expect(strip.scrollWidth).toBeLessThanOrEqual(strip.clientWidth);
  },
};

/** @type {StoryObj<typeof RequestsPage>} */
export const TimedOut = {
  args: { id: 'r_question' },
  beforeEach: fixtures(
    [
      {
        ...items[2],
        waitingOn: 'human',
        escalationReason: 'The orchestrator did not answer.',
      },
    ],
    'human'
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const reason = await canvas.findByText(/The orchestrator did not answer/);
    await expect(reason).toBeVisible();
    const reply = await canvas.findByRole('button', { name: 'Send reply' });
    await expect(reply).toBeVisible();
    // A phone shows the request instead of the list, with a way back.
    const phone = window.innerWidth < 600;
    const back = canvas.getByText('Back to requests');
    const list = canvasElement.querySelector('.request-list');
    await expect(back.checkVisibility()).toBe(phone);
    await expect(list?.checkVisibility()).toBe(!phone);
    if (phone) {
      await expect(back.getBoundingClientRect().top).toBeLessThan(60);
      await expect(back).toHaveAttribute('href', '#/requests?group=human');
    }
  },
};

/** @type {StoryObj<typeof RequestsPage>} */
export const Behind = {
  beforeEach: fixtures(items, 'agent', 3),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const post = spyOn(api, 'post').mockResolvedValue({});
    try {
      await expect(
        canvas.getByText('Orchestrator is behind: 3 requests waiting')
      ).toBeVisible();
      await userEvent.click(canvas.getByRole('button', { name: 'Nudge' }));
      await expect(post).toHaveBeenCalledWith('/orchestrator/nudge', {});
    } finally {
      post.mockRestore();
    }
  },
};

/**
 * Renders the reply editor only while there is a verified dashboard session.
 * @returns {VNode} Markup for the reply form.
 */
const SessionReply = () => {
  const state = authState.value;
  return state?.authenticated
    ? html`<${ReplyForm} id="session-reply" onSent=${() => {}} />`
    : html`<p>Sign in again</p>`;
};

/** @type {StoryObj<typeof RequestsPage>} */
export const ExpiredReplySession = {
  render: SessionReply,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const owner = authState.value;
    if (!owner?.user?.person) {
      throw new Error('Expected a verified owner');
    }
    const originalFetch = globalThis.fetch;
    let current = owner;
    let expired = true;
    const unsubscribe = onUnauthenticated(() => {
      void refreshAuth();
    });
    globalThis.fetch = async (input, init) => {
      switch (String(input)) {
        case '/api/v1/auth/state':
          return Response.json(current);
        case '/api/v1/auth/logout':
          current = { ...owner, authenticated: false, user: null };
          return new Response(null, { status: 204 });
        case '/api/v1/requests/session-reply/reply':
          if (expired) {
            expired = false;
            current = { ...owner, authenticated: false, user: null };
            return new Response(null, { status: 401 });
          }
          return Response.json({});
        default:
          return originalFetch(input, init);
      }
    };
    /**
     * Find the editor after the auth screen remounts it.
     * @returns {Promise<HTMLElement>} Promise for the matching control once it appears in the story.
     */
    const editor = () => canvas.findByRole('textbox', { name: 'Reply' });
    /** Submit the open reply. */
    const send = async () => {
      const button = canvas.getByRole('button', { name: 'Send reply' });
      await userEvent.click(button);
    };
    try {
      const initial = await editor();
      await userEvent.type(initial, 'Reply prepared before expiry');
      await send();
      await canvas.findByText('Sign in again');
      current = owner;
      await refreshAuth();
      const resumed = await editor();
      await expect(resumed).toHaveValue('Reply prepared before expiry');
      await send();
      await waitFor(() => expect(resumed).toHaveValue(''));

      await userEvent.type(resumed, 'Discard on sign-out');
      await signOut();
      await canvas.findByText('Sign in again');
      current = owner;
      await refreshAuth();
      const signedBackIn = await editor();
      await expect(signedBackIn).toHaveValue('');

      await userEvent.type(signedBackIn, 'Private to the first owner');
      current = {
        ...owner,
        user: { ...owner.user, person: { ...owner.user.person, id: 'other' } },
      };
      await refreshAuth();
      await waitFor(() => expect(signedBackIn).toHaveValue(''));
    } finally {
      globalThis.fetch = originalFetch;
      unsubscribe();
    }
  },
};

/** @type {StoryObj<typeof RequestsPage>} */
export const OpenChat = {
  render: () => html`<${RequestsPage} /><${ChatDock} />`,
  beforeEach: fixtures([]),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    chatDraft.value = 'Existing';
    requestDraft('compose').setTitle('Draft title');
    requestDraft('compose').setText('Draft message');
    const button = canvas.getByRole('button', {
      name: 'Message the orchestrator',
    });
    await userEvent.click(button);
    const box = await within(document.body).findByPlaceholderText(
      'Message the orchestrator'
    );
    await waitFor(() => expect(box).toHaveFocus());
    await waitFor(() =>
      expect(box).toHaveValue('Existing\n\nDraft title\n\nDraft message')
    );
    await expect(requestDraft('compose').text).toBe('');
    await expect(requestDraft('migrated-chat').text).toContain('Draft message');
    if (!box.closest('dialog')) {
      await userEvent.click(button);
      await expect(box).toHaveFocus();
    }
    chatDraft.value = '';
    await expect(requestDraft('migrated-chat').text).toBe('');
    chatOpen.value = false;
  },
};

/** @type {StoryObj<typeof RequestsPage>} */
export const SendMigratedDraft = {
  render: () => html`<${RequestsPage} /><${ChatDock} />`,
  beforeEach: fixtures([]),
  play: async ({ canvasElement }) => {
    const open = within(canvasElement).getByRole('button', {
      name: 'Message the orchestrator',
    });
    const body = within(document.body);
    const post = spyOn(api, 'post');
    const messages = chatMessages.peek();
    try {
      for (const [key, success] of /** @type {const} */ ([
        ['compose', false],
        ['compose', true],
        ['migrated-chat', false],
        ['migrated-chat', true],
      ])) {
        const pending = Promise.withResolvers();
        post.mockReturnValueOnce(pending.promise);
        const draft = requestDraft(key);
        draft.setText('Original message');
        draft.setTitle('Pending title');
        draft.setText('');
        await expect(composerKey()).toBe(key);
        await userEvent.click(open);
        const box = await body.findByPlaceholderText(
          'Message the orchestrator'
        );
        await waitFor(() => expect(box).toHaveValue('Pending title'));
        await userEvent.click(body.getByRole('button', { name: 'Send' }));
        await expect(chatSending.peek()).toBe(true);
        chatOpen.value = false;
        await waitFor(() => expect(box).not.toBeInTheDocument());
        if (success) {
          pending.resolve({
            message: {
              id: 1,
              text: 'Pending title',
              createdAt: now,
              direction: 'in',
            },
          });
        } else {
          pending.reject(new Error('Offline'));
        }
        await waitFor(() => expect(chatSending.peek()).toBe(false));
        const expected = success ? '' : 'Pending title';
        await expect(requestDraft('migrated-chat').text).toBe(expected);
        for (const source of ['compose', 'migrated-chat']) {
          await expect(requestDraft(source).title).toBe('');
        }
        await expect(requestDraft('compose').text).toBe('');
        await userEvent.click(open);
        const reopened = await body.findByPlaceholderText(
          'Message the orchestrator'
        );
        await waitFor(() => expect(reopened).toHaveFocus());
        await expect(reopened).toHaveValue(expected);
        chatDraft.value = '';
        chatOpen.value = false;
        await waitFor(() => expect(reopened).not.toBeInTheDocument());
      }
    } finally {
      post.mockRestore();
      chatMessages.value = messages;
      chatOpen.value = false;
      chatDraft.value = '';
    }
  },
};

/** @type {StoryObj<typeof RequestsPage>} */
export const FilteredEmpty = {
  beforeEach: fixtures([items[0]], 'human'),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const show = await canvas.findByRole('button', {
      name: 'Reset filters',
    });
    await userEvent.click(show);
    await canvas.findByText('Missing dependency');
  },
};

const unscoped = [
  ['Alice via token:client', 'Alice via client'],
  ['Alice via token:job j_demo', 'Alice via a job'],
  ['token:job j_demo', 'a job'],
];

/** @type {StoryObj<typeof RequestsPage>} */
export const Narrow = {
  render: () => html`<div class=${styles.narrow}><${RequestsPage} /></div>`,
  beforeEach: fixtures([
    {
      ...items[0],
      title: 'A long build title '.repeat(15),
      jobId: 'j_demo',
      fromLabel: 'token:job j_demo',
      text: 'Investigate '.repeat(50),
    },
    ...unscoped.map(([fromLabel], i) => ({
      ...items[1],
      id: `r_actor_${i}`,
      fromLabel,
    })),
  ]),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    for (const [, sender] of unscoped) {
      const label = await canvas.findByText(sender);
      await expect(label.closest('a')).toBeNull();
    }
    const job = await canvas.findByRole('link', {
      name: 'Fix license list',
    });
    await expect(job).toHaveAttribute('href', '#/jobs/j_demo');
  },
};

const combinations = items.flatMap(item =>
  [
    { waitingOn: 'agent' },
    { waitingOn: 'human' },
    { waitingOn: 'none', status: 'closed', closeReason: 'answered' },
    { waitingOn: 'none', status: 'closed' },
    { waitingOn: undefined },
  ].map((state, index) => ({ ...item, ...state, id: `${item.id}_${index}` }))
);

/** @type {StoryObj<typeof RequestsPage>} */
export const AllStates = {
  render: () => html`<${RequestList} status="all" items=${combinations} />`,
};

/** @type {StoryObj<typeof RequestsPage>} */
export const ReplySavedForReload = {
  render: SessionReply,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const editor = await canvas.findByRole('textbox', { name: 'Reply' });
    await userEvent.type(editor, 'Keep this reply across a reload');
    await expect(
      sessionStorage.getItem('vespiary.request-drafts') ?? ''
    ).toContain('Keep this reply across a reload');
  },
};

/**
 * Start on the leader with chat disabled and a saved request.
 * @returns {() => void} Callback that runs the deferred operation.
 */
const chatDisabled = () => {
  const cleanup = fixtures([])();
  status.value = /** @type {any} */ ({
    ...status.value,
    chat: { enabled: false },
  });
  requestDraft('compose').setTitle('Deployment');
  requestDraft('compose').setText('Check the rollout');
  return cleanup;
};

/** @type {StoryObj<typeof RequestsPage>} */
export const SendWithoutChat = {
  parameters: {
    rights: { admin: false, actions: ['request'], projects: null },
  },
  beforeEach: chatDisabled,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const button = canvas.getByRole('button', {
      name: 'Message the orchestrator',
    });
    await expect(button).toBeEnabled();
    await userEvent.click(button);
    const message = await canvas.findByRole('textbox', { name: 'Message' });
    await expect(message).toBeVisible();
    await expect(message).toHaveValue('Check the rollout');
    await expect(canvas.getByDisplayValue('Deployment')).toBeVisible();
    const post = spyOn(api, 'post').mockResolvedValue({
      id: 'r_new',
      waitingOn: 'agent',
    });
    try {
      await userEvent.click(canvas.getByRole('button', { name: 'Send' }));
      await expect(post).toHaveBeenCalledWith('/requests', {
        title: 'Deployment',
        text: 'Check the rollout',
      });
      await waitFor(() => expect(requestDraft('compose').text).toBe(''));
      await expect(
        sessionStorage.getItem('vespiary.request-drafts')
      ).toBeNull();
    } finally {
      post.mockRestore();
    }
  },
};

/** @type {StoryObj<typeof RequestsPage>} */
export const NoRequestPermissionWithoutChat = {
  parameters: { rights: { admin: false, actions: ['ask'], projects: null } },
  beforeEach: chatDisabled,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(
      canvas.queryByRole('button', { name: 'Message the orchestrator' })
    ).toBeNull();
    await expect(canvas.queryByRole('textbox', { name: 'Message' })).toBeNull();
    await expect(requestDraft('compose').text).toBe('Check the rollout');
  },
};

/** @type {StoryObj<typeof RequestsPage>} */
export const CloseInPlace = {
  args: { id: 'r_17' },
  beforeEach: () =>
    fixtures(
      Array.from({ length: 36 }, (_, i) => ({
        ...items[2],
        id: `r_${i}`,
        title: `Request ${i}`,
      }))
    )(),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const close = await canvas.findByRole('button', { name: 'Close' });
    const title = await canvas.findByText('Request 18');
    const next = title.closest('.request-row');
    const list = title.closest('.request-list');
    const phone = window.innerWidth < 600;
    next?.scrollIntoView({ block: 'center' });
    const top = list?.scrollTop;
    await userEvent.click(close);
    if (phone) {
      await waitFor(() =>
        expect(canvas.getByRole('heading', { level: 1 })).toHaveFocus()
      );
      return;
    }
    await expect(top).toBeGreaterThan(0);
    await waitFor(() => expect(next).toHaveFocus());
    await expect(route.value.query.get('group')).toBe('waiting');
    await expect(list?.scrollTop).toBe(top);
  },
};
