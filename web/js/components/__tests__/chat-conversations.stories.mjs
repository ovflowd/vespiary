import { expect, fn, userEvent, waitFor, within } from 'storybook/test';

import { api, ApiError } from '../../lib/api.mjs';
import { loadChat } from '../../lib/chat/messages.mjs';
import {
  chatPreference,
  CONVERSATION_KEY,
  saveChatPreference,
} from '../../lib/chat/preferences.mjs';
import {
  chatDraft,
  chatDraftFiles,
  chatLoading,
  chatMessages,
  chatOpen,
  resetChat,
} from '../../lib/chat/state.mjs';
import { followChat } from '../../lib/chat/subscription.mjs';
import { html } from '../../lib/html.mjs';
import { connectLive, disconnectLive } from '../../lib/live.mjs';
import { ConversationControls } from '../chat/conversations.mjs';
import { ChatButton, ChatPanel } from '../chat/panel.mjs';
import { ConfirmHost } from '../dialog.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */
/** @import { ChatFile, ChatMessage } from '../../types.d.ts' */

const NOW = Date.now();

/**
 * A message of a conversation.
 *
 * @param {number} id - Its id
 * @param {Partial<ChatMessage>} fields - What it says
 * @returns {ChatMessage} The message
 */
const message = (id, fields) => ({
  id,
  direction: 'out',
  kind: 'text',
  text: '',
  parts: [],
  requestId: null,
  receivedAt: null,
  createdAt: NOW - (20 - id) * 60_000,
  ...fields,
});

const CONVERSATION = [
  message(1, {
    direction: 'in',
    text: 'Did the **acme-web** deploy go out?',
    receivedAt: NOW - 19 * 60_000,
  }),
  message(2, { text: 'Yes, `v4.18.0` is live since 14:02.' }),
];

/** @type {ChatFile} */
const FILE = {
  key: 1,
  name: 'notes.md',
  state: 'ready',
  upload: {
    id: 'wu_notes',
    kind: 'file',
    name: 'notes.md',
    mime: 'text/markdown',
    size: 18,
  },
};

// Apart from the panel's own stories: their pages stay mounted, and one that
// notices the next sign-in empties the chat of the story running then.
/** @type {Meta<typeof ChatPanel>} */
export default {
  title: 'Chat/Conversations',
  component: ChatPanel,
  subcomponents: { ConversationControls },
  args: {
    messages: [],
    commands: [],
    onSend: async () => {},
    onClose: () => {},
  },
};

const LONG_TITLE =
  'Why did the nightly build of the documentation fail three times in a row?';

/**
 * A daemon with two conversations, which the panel changes.
 * @param {string} [title] - Name of the newest one
 * @returns {() => Promise<() => void>} Story setup and cleanup
 */
const conversationServer =
  (title = 'Release planning') =>
  async () => {
    resetChat();
    const { get, post } = api;
    /** @type {{id:string,title:string,messages:ChatMessage[]}[]} */
    let chats = [
      { id: 'second', title, messages: [message(5, { text: 'Planned.' })] },
      { id: 'main', title: 'Chat', messages: CONVERSATION },
    ];
    /**
     * @param {string | undefined} id - The conversation asked for
     * @returns {typeof chats[number]} It, or the original
     */
    const find = id => {
      const chat = id ? chats.find(item => item.id === id) : chats.at(-1);
      if (!chat) {
        throw new ApiError(404, 'E_NOT_FOUND', 'Conversation not found.');
      }
      return chat;
    };
    api.get = /** @type {typeof api.get} */ (
      async (/** @type {string} */ url) => {
        const query = new URL(url, 'http://chat').searchParams;
        const chat = find(query.get('conversationId') ?? undefined);
        return {
          conversations: chats.map(item => ({
            id: item.id,
            title: item.title,
          })),
          conversationId: chat.id,
          messages: query.has('before') ? [] : chat.messages,
          readId: 9,
          unread: 0,
          counts: { second: 2 },
        };
      }
    );
    api.post = /** @type {typeof api.post} */ (
      async (/** @type {string} */ _url, /** @type {any} */ body) => {
        if (body.action === 'create') {
          chats = [{ id: 'new', title: 'New chat', messages: [] }, ...chats];
          return { id: 'new' };
        }
        const chat = find(body.conversationId);
        if (body.action === 'rename') {
          Object.assign(chat, { title: body.title });
        } else {
          chat.messages = [];
        }
        if (body.action === 'delete') {
          chats = chats.filter(item => item !== chat);
          return { id: chats[0].id };
        }
        return { id: chat.id };
      }
    );
    chatOpen.value = true;
    await loadChat();
    return () => {
      Object.assign(api, { get, post });
      saveChatPreference(CONVERSATION_KEY, '');
      resetChat();
    };
  };

/** @type {StoryObj<typeof ChatPanel>} */
export const Switching = {
  parameters: { layout: 'fullscreen' },
  beforeEach: conversationServer(),
  render: args =>
    html`<aside class="chat-dock" aria-label="Chat">
        <${ChatPanel}
          ...${args}
          history
          id="chat-dock"
          messages=${chatMessages.value}
          loading=${chatLoading.value}
          composer=${{ draft: chatDraft, files: chatDraftFiles }}
        />
      </aside>
      <${ConfirmHost} />`,
  play: async ({ canvas }) => {
    const picker = canvas.getByRole('combobox', { name: 'Conversation' });
    const box = canvas.getByRole('textbox', { name: 'Message' });
    await canvas.findByRole('option', { name: 'Release planning (2 unread)' });
    await userEvent.type(box, 'Not sent yet');
    picker.focus();
    await userEvent.selectOptions(picker, 'second');
    await canvas.findByText('Planned.');
    await expect(canvas.queryByText(/is live since/)).toBeNull();
    await expect(picker).toHaveFocus();
    await expect(chatPreference(CONVERSATION_KEY)).toBe('second');
    await expect(box).toHaveValue('Not sent yet');
    await userEvent.selectOptions(picker, 'main');
    await canvas.findByText(/is live since/);
    await expect(canvas.queryByText(/^Vespiary: /)).toBeNull();
    await userEvent.selectOptions(picker, 'second');
    await canvas.findByText('Planned.');

    await userEvent.click(canvas.getByRole('button', { name: 'Clear' }));
    const question = await canvas.findByRole('alertdialog', {
      name: 'Permanently clear this chat’s messages?',
    });
    await userEvent.click(
      within(question).getByRole('button', { name: 'Cancel' })
    );
    await canvas.findByText('Planned.');
    await userEvent.click(canvas.getByRole('button', { name: 'Clear' }));
    const again = await canvas.findByRole('alertdialog');
    await userEvent.click(within(again).getByRole('button', { name: 'Clear' }));
    await canvas.findByText('Ask the orchestrator');
    await expect(canvas.getByRole('button', { name: 'Clear' })).toBeDisabled();
    await expect(picker).toHaveValue('second');
    if (!matchMedia('(pointer: coarse)').matches) {
      await waitFor(() => expect(box).toHaveFocus());
    }
  },
};

/** @type {StoryObj<typeof ChatPanel>} */
export const Edits = {
  ...Switching,
  play: async ({ canvas }) => {
    const picker = canvas.getByRole('combobox', { name: 'Conversation' });
    const menu = canvas.getByRole('button', { name: 'More chat actions' });
    const box = canvas.getByRole('textbox', { name: 'Message' });
    chatDraftFiles.value = [FILE];
    await userEvent.type(box, 'Not sent yet');
    await userEvent.click(canvas.getByRole('button', { name: 'New chat' }));
    await waitFor(() => expect(picker).toHaveValue('new'));

    await userEvent.click(menu);
    await userEvent.click(canvas.getByRole('button', { name: 'Rename' }));
    const dialog = await canvas.findByRole('dialog', { name: 'Rename chat' });
    const name = within(dialog).getByRole('textbox', { name: 'Name' });
    await userEvent.clear(name);
    await expect(
      within(dialog).getByRole('button', { name: 'Rename' })
    ).toBeDisabled();
    await userEvent.type(name, 'Hiring{Enter}');
    await canvas.findByRole('option', { name: 'Hiring' });
    await waitFor(() => expect(menu).toHaveFocus());

    await userEvent.click(menu);
    await userEvent.click(canvas.getByRole('button', { name: 'Delete' }));
    const question = await canvas.findByRole('alertdialog', {
      name: 'Delete this chat and all its messages?',
    });
    await userEvent.click(
      within(question).getByRole('button', { name: 'Delete' })
    );
    await canvas.findByText('Planned.');
    await expect(picker).toHaveValue('second');
    await expect(canvas.queryByRole('option', { name: 'Hiring' })).toBeNull();

    // Another tab deletes the conversation shown here.
    await api.post('/messaging/web/conversations', {
      action: 'delete',
      conversationId: 'second',
    });
    await loadChat();
    await canvas.findByText(/is live since/);
    await expect(picker).toHaveValue('main');
    await expect(box).toHaveValue('Not sent yet');
    await expect(chatDraftFiles.value).toEqual([FILE]);
  },
};

/** @type {StoryObj<typeof ChatPanel>} */
export const LongName = {
  ...Switching,
  beforeEach: conversationServer(LONG_TITLE),
  play: async ({ canvas, canvasElement }) => {
    const picker = canvas.getByRole('combobox', { name: 'Conversation' });
    await userEvent.selectOptions(picker, 'second');
    await canvas.findByText('Planned.');
    const row = /** @type {HTMLElement} */ (picker.parentElement);
    await expect(row.scrollWidth).toBe(row.clientWidth);
    await expect(canvasElement.scrollWidth).toBe(canvasElement.clientWidth);
    const menu = canvas.getByRole('button', { name: 'More chat actions' });
    await expect(menu.getBoundingClientRect().top).toBeCloseTo(
      picker.getBoundingClientRect().top,
      0
    );
  },
};

/** @type {StoryObj<typeof ChatPanel>} */
export const AcrossTabs = {
  render: () => html`<${ChatButton} />`,
  play: async () => {
    const { get, stream } = api;
    const events = Object.assign(new EventTarget(), { close: fn() });
    const first = Promise.withResolvers();
    /** @type {string[]} */
    const asked = [];
    let messages = [message(300, { text: 'Newest' })];
    api.stream = () => /** @type {any} */ (events);
    api.get = /** @type {any} */ (
      async (/** @type {string} */ url) => {
        asked.push(url);
        if (asked.length === 1) {
          await first.promise;
        }
        return {
          conversations: [{ id: 'main', title: 'Chat' }],
          conversationId: 'main',
          messages,
          readId: 300,
          unread: 0,
          counts: {},
        };
      }
    );
    /**
     * @param {Record<string, unknown>} data - What the event names
     * @returns {boolean} Whether the event was handled
     */
    const announce = data =>
      events.dispatchEvent(
        new MessageEvent('webchat.message', {
          data: JSON.stringify({
            type: 'webchat.message',
            data: { personId: 'me', ...data },
          }),
        })
      );
    connectLive();
    saveChatPreference(CONVERSATION_KEY, 'main');
    const stop = followChat();
    try {
      await expect(asked[0]).toContain('conversationId=main');
      // An answer arrives before the thread has loaded.
      announce({ messageId: 300 });
      await waitFor(() => expect(asked).toHaveLength(2));
      await expect(asked[1]).not.toContain('after=');
      first.resolve(undefined);
      await waitFor(() => expect(chatMessages.value).toHaveLength(1));

      // Earlier pages stay loaded when only the read state changes.
      chatMessages.value = [message(1, { text: 'Old' }), ...messages];
      announce({});
      await waitFor(() => expect(asked).toHaveLength(3));
      await expect(asked[2]).toContain('after=300');
      await expect(chatMessages.value).toHaveLength(2);

      messages = [];
      announce({ conversationId: 'main' });
      await waitFor(() => expect(chatMessages.value).toEqual([]));
    } finally {
      stop();
      disconnectLive();
      Object.assign(api, { get, stream });
      saveChatPreference(CONVERSATION_KEY, '');
      resetChat();
    }
  },
};
