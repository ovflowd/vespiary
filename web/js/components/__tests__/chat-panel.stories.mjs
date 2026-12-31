import { expect, fn, userEvent, waitFor, within } from 'storybook/test';

import { api, ApiError } from '../../lib/api.mjs';
import { loadChat } from '../../lib/chat/messages.mjs';
import {
  saveChatPreference,
  toggleChat,
  WIDTH_KEY,
  OPEN_KEY,
  chatPreference,
} from '../../lib/chat/preferences.mjs';
import {
  chatCommands,
  chatDraft,
  chatDraftFiles,
  chatSending,
  resetChat,
  chatMessages,
  chatOpen,
  chatReadId,
  chatUnread,
} from '../../lib/chat/state.mjs';
import { followChat } from '../../lib/chat/subscription.mjs';
import { html } from '../../lib/html.mjs';
import { connectLive, disconnectLive } from '../../lib/live.mjs';
import { authState } from '../../lib/session.mjs';
import { status } from '../../lib/status.mjs';
import { Composer } from '../chat/composer.mjs';
import { FileChip } from '../chat/file-chip.mjs';
import { ChatLog } from '../chat/log.mjs';
import { ChatMessageItem } from '../chat/message.mjs';
import { ChatButton, ChatDock, ChatPanel } from '../chat/panel.mjs';
import { Announcer, ThreadItems } from '../chat/thread.mjs';
import { ChatWaiting } from '../chat/waiting.mjs';
import { WebChatCard } from '../chat/web-card.mjs';
import { Shell } from '../layout.mjs';
import { SideSheet } from '../side-sheet.mjs';
import { expectSheetAlignment, expectSheetContrast } from './sheet-surface.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */
/** @import { ChatFile, ChatMessage, ChatWait } from '../../types.d.ts' */

const MINUTE = 60_000;
const DAY = 86_400_000;
const NOW = Date.now();

/** A picture stands in for an upload: the catalog has no daemon to serve one. */
const PICTURE = `data:image/svg+xml,${encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="200"><rect width="320" height="200" fill="#efede7"/><path d="M20 170l70-60 50 40 60-80 100 100z" fill="#b26f00"/><circle cx="250" cy="50" r="22" fill="#1b5fb8"/></svg>'
)}`;

/**
 * A message of the thread.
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
  createdAt: NOW - (20 - id) * MINUTE,
  ...fields,
});

const CONVERSATION = [
  message(1, {
    direction: 'in',
    text: 'Did the **acme-web** deploy go out? Anything I should look at?',
    receivedAt: NOW - 19 * MINUTE,
  }),
  message(2, {
    text: [
      'Yes, `v4.18.0` is live since 14:02. Two things:',
      '',
      '1. The checkout total fix is in.',
      '2. One flaky test was retried, see [the job](#/jobs/j_01demo).',
      '',
      '```sh',
      'vespiary jobs show j_01demo',
      '```',
    ].join('\n'),
    parts: [{ type: 'request', requestId: 'r_01demo' }],
  }),
  message(3, {
    direction: 'in',
    text: '/status',
    receivedAt: NOW - 17 * MINUTE,
  }),
  message(4, {
    text: '**Orchestrator** running, 2 jobs queued, 1 running.\nUsage 38 % of the 5 h window.',
  }),
];

const ATTACHMENTS = [
  message(1, {
    direction: 'in',
    text: 'The header overlaps the menu on phones. Screenshot and the HAR attached.',
    receivedAt: NOW - 18 * MINUTE,
    parts: [
      {
        type: 'image',
        uploadId: 'wu_shot',
        name: 'header-overlap.png',
        mime: 'image/png',
        size: 48_213,
      },
      {
        type: 'file',
        uploadId: 'wu_har',
        name: 'session.har.json',
        mime: 'application/json',
        size: 812_440,
      },
    ],
  }),
  message(2, {
    text: 'Got both. Queued a fix for **marketing-site** and will answer here.',
  }),
];

const DAYS = [
  message(1, {
    direction: 'in',
    text: 'Is the nightly backup green?',
    receivedAt: NOW - 6 * DAY,
    createdAt: NOW - 6 * DAY,
  }),
  message(2, {
    text: 'Yes, all 4 nodes backed up.',
    createdAt: NOW - 6 * DAY + MINUTE,
  }),
  message(3, {
    direction: 'in',
    text: 'Deploy acme-web.',
    receivedAt: NOW - DAY,
    createdAt: NOW - DAY,
  }),
  message(4, {
    text: 'Deployed `v4.18.0`.',
    createdAt: NOW - DAY + 2 * MINUTE,
  }),
  message(5, {
    direction: 'in',
    text: 'Thanks. Anything failing today?',
    receivedAt: NOW - 2 * MINUTE,
    createdAt: NOW - 2 * MINUTE,
  }),
];

const WORKING = [
  message(1, {
    direction: 'in',
    text: 'Rebuild the docs site and tell me when it is done.',
    receivedAt: NOW - 3 * MINUTE,
  }),
];

/** What the story's other tab does, set by its `beforeEach`. */
const otherTab = { reply: () => {}, read: () => {} };

/** @type {ChatWait} */
const WAITING = {
  requestId: 'r_demo',
  since: NOW - 3 * MINUTE,
  delivered: true,
  cause: null,
};

const PROGRESS = [
  message(2, {
    kind: 'progress',
    requestId: 'r_demo',
    text: '- Job `a1b2c3` started on node-2\n- Job `a1b2c3` pushed `docs/rebuild`\n- Job `a1b2c3` succeeded in 4 min',
  }),
  message(3, { kind: 'progress', text: 'Nightly job started' }),
  message(4, { kind: 'notice', text: 'The daily brief moved to 09:00.' }),
];

const APPROVAL = [
  message(5, {
    kind: 'approval',
    text: 'Approval needed: deploy acme-web',
    parts: [{ type: 'approval', ref: 'R2DN' }],
  }),
];

const COMMANDS = [
  { name: 'status', usage: '/status', help: 'orchestrator, queue and usage' },
  { name: 'queue', usage: '/queue', help: 'the next queued jobs' },
  { name: 'jobs', usage: '/jobs', help: 'running and recently finished jobs' },
  { name: 'job', usage: '/job <id>', help: "one job's details" },
  { name: 'cancel', usage: '/cancel <id>', help: 'cancel a job' },
];

/** @type {ChatFile[]} */
const REFUSED_FILES = [
  {
    key: 1,
    name: 'diagram.png',
    state: 'ready',
    upload: {
      id: 'wu_ok',
      kind: 'image',
      name: 'diagram.png',
      mime: 'image/png',
      size: 18_000,
    },
  },
  {
    key: 2,
    name: 'installer.exe',
    state: 'failed',
    error: 'Type exe not accepted (image, pdf only).',
  },
  { key: 3, name: 'notes.md', state: 'uploading' },
];

/** @type {Meta<typeof ChatPanel>} */
export default {
  title: 'Chat/ChatPanel',
  component: ChatPanel,
  subcomponents: {
    Composer,
    ChatLog,
    FileChip,
    ChatMessageItem,
    ChatDock,
    ChatButton,
    WebChatCard,
    Announcer,
    ThreadItems,
    ChatWaiting,
  },
  args: {
    messages: [],
    commands: COMMANDS,
    onSend: async () => {},
    onClose: () => {},
    uploadSrc: () => PICTURE,
  },
  render: args =>
    html`<aside class="chat-dock" aria-label="Chat">
      <${ChatPanel} ...${args} />
    </aside>`,
};

/** @type {StoryObj<typeof ChatPanel>} */
export const Empty = {
  play: async ({ canvas }) => {
    const box = canvas.getByRole('textbox', { name: 'Message' });
    await expect(box).toHaveAccessibleDescription(/\/ lists commands/);
    await expect(
      canvas.getByRole('button', { name: 'Attach files' })
    ).toBeVisible();
    await expect(canvas.getByRole('button', { name: 'Send' })).toBeDisabled();
    await userEvent.type(box, '**hello**');
    await userEvent.keyboard('{Control>}{Shift>}p{/Shift}{/Control}');
    await expect(box).toBeVisible();
    await expect(canvas.queryByRole('tab')).toBeNull();
    await expect(
      canvas.queryByText(/characters|tokens|Markdown help/)
    ).toBeNull();
    await userEvent.clear(box);
  },
};

/** @type {StoryObj<typeof ChatPanel>} */
export const ComposerAlignment = {
  play: async ({ canvas }) => {
    const box = canvas.getByRole('textbox', { name: 'Message' });
    const editor = box.closest('.md-editor');
    if (!editor) {
      throw new Error('Expected the message field border');
    }
    const attach = canvas.getByRole('button', { name: 'Attach files' });
    const send = canvas.getByRole('button', { name: 'Send' });
    const single = editor.getBoundingClientRect();
    for (const button of [attach, send]) {
      const bounds = button.getBoundingClientRect();
      await expect(bounds.height).toBeCloseTo(single.height, 1);
      await expect(bounds.bottom).toBeCloseTo(single.bottom, 1);
      if (matchMedia('(pointer: coarse)').matches) {
        await expect(bounds.height).toBeGreaterThanOrEqual(44);
        await expect(bounds.width).toBeGreaterThanOrEqual(44);
      }
    }

    await userEvent.type(box, 'First{Shift>}{Enter}{/Shift}Second');
    const multiline = editor.getBoundingClientRect();
    await expect(multiline.height).toBeGreaterThan(single.height);
    for (const button of [attach, send]) {
      const bounds = button.getBoundingClientRect();
      await expect(bounds.height).toBeCloseTo(single.height, 1);
      await expect(bounds.bottom).toBeCloseTo(multiline.bottom, 1);
    }
  },
};

/** @type {StoryObj<typeof ChatPanel>} */
export const Conversation = { args: { messages: CONVERSATION } };

/** @type {StoryObj<typeof ChatPanel>} */
export const Attachments = { args: { messages: ATTACHMENTS } };

/** @type {StoryObj<typeof ChatPanel>} */
export const Days = { args: { messages: DAYS, now: NOW } };

/** @type {StoryObj<typeof ChatPanel>} */
export const Working = {
  args: { messages: WORKING, waiting: WAITING },
  play: async ({ canvasElement }) => {
    await expect(canvasElement.querySelector('.chat-working')).toBeVisible();
    await expect(canvasElement.querySelector('.chat-delayed')).toBeNull();
  },
};

/** @type {StoryObj<typeof ChatPanel>} */
export const DelayedStopped = {
  args: {
    messages: [{ ...WORKING[0], receivedAt: null }],
    waiting: { ...WAITING, delivered: false, cause: 'stopped' },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const [shown] = await canvas.findAllByText(
      /Reply delayed\. The orchestrator is stopped\. Vespiary saved your/
    );
    await expect(shown).toBeVisible();
    await expect(canvasElement.querySelector('.chat-working')).toBeNull();
    await expect(canvas.queryByText('Received')).toBeNull();
    await waitFor(() =>
      expect(
        canvasElement.querySelector('.sr-only[aria-live="polite"]')
      ).toHaveTextContent(/Reply delayed/)
    );
    await expect(
      canvas.getByRole('link', { name: 'Open the orchestrator' })
    ).toHaveAttribute('href', '#/orchestrator');
    await expect(
      canvas.getByRole('link', { name: 'Open the request' })
    ).toHaveAttribute('href', '#/requests/r_demo');
  },
};

/** @type {StoryObj<typeof ChatPanel>} */
export const DelayedBusy = {
  args: { messages: WORKING, waiting: { ...WAITING, cause: 'busy' } },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const [shown] = await canvas.findAllByText(
      /The orchestrator is busy\. It has your .* message\./
    );
    await expect(shown).toBeVisible();
    await expect(canvas.getByText('Received')).toBeVisible();
    await expect(
      canvas.queryByRole('link', { name: 'Open the orchestrator' })
    ).toBeNull();
  },
};

/**
 * A member, who may ask but not attach files: no Attach, and no word of
 * files.
 *
 * @type {StoryObj<typeof ChatPanel>}
 */
export const Member = { args: { canAttach: false } };

/** @type {StoryObj<typeof ChatPanel>} */
export const ConversationOnly = {
  args: { messages: [...WORKING, ...PROGRESS, ...APPROVAL] },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByText('3 updates')).toBeInTheDocument();
    await expect(canvas.queryByText(/daily brief/)).toBeNull();
    await expect(canvasElement.querySelectorAll('.chat-message')).toHaveLength(
      2
    );
  },
};

/** @type {StoryObj<typeof ChatPanel>} */
export const CommandSuggestions = {
  args: { composer: { initialText: '/jo' } },
};

/** @type {StoryObj<typeof ChatPanel>} */
export const UploadRefused = {
  args: {
    messages: CONVERSATION.slice(0, 2),
    composer: {
      initialText: 'Here is the diagram.',
      initialFiles: REFUSED_FILES,
    },
  },
};

/** @type {StoryObj<typeof ChatPanel>} */
export const RateLimited = {
  args: {
    messages: CONVERSATION,
    composer: { initialError: 'Too many messages. Try again in 12 min.' },
  },
};

/** @type {StoryObj<typeof ChatPanel>} */
export const Offline = { args: { messages: CONVERSATION, offline: true } };

/** @type {StoryObj<typeof ChatPanel>} */
export const NotTheLeader = {
  args: {
    error: new ApiError(503, 'E_UNAVAILABLE', 'messaging runs on the leader'),
    onRetry: () => {},
  },
};

/** @type {StoryObj<typeof ChatPanel>} */
export const TurnedOff = {
  args: {
    error: new ApiError(503, 'E_UNAVAILABLE', 'the dashboard chat is off', {
      details: { reason: 'off' },
    }),
    onRetry: () => {},
  },
};

/**
 * On a phone the chat opens as a full-screen sheet.
 *
 * @type {StoryObj<typeof ChatPanel>}
 */
export const Phone = {
  args: { messages: CONVERSATION, dialog: true },
  globals: { viewport: { value: 'small' } },
  render: args =>
    html`<${SideSheet} narrow open=${true} title="Chat" onClose=${() => {}}
      ><${ChatPanel} ...${args}
    /><//>`,
};

/** @type {StoryObj<typeof ChatPanel>} */
export const ButtonWithUnread = {
  beforeEach: () => {
    chatMessages.value = [message(1, { text: 'Done' })];
    chatReadId.value = 0;
    chatOpen.value = false;

    return () => {
      chatMessages.value = [];
      chatReadId.value = 0;
    };
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await canvas.findByRole('button', { name: 'Chat, 1 unread' });
    chatReadId.value = 1;
    await canvas.findByRole('button', { name: 'Chat' });
    chatReadId.value = 0;
  },
  render: () => html`<${ChatButton} />`,
};

/**
 * A reply that arrives marks the button, and reading it in another tab
 * clears the mark here.
 *
 * @type {StoryObj<typeof ChatPanel>}
 */
export const ButtonAcrossTabs = {
  beforeEach: () => {
    const { get, stream } = api;
    const events = Object.assign(new EventTarget(), { close: fn() });
    const answer = message(2, { text: 'Done' });
    let page = {
      messages: /** @type {ChatMessage[]} */ ([]),
      readId: 0,
      unread: 0,
    };

    api.stream = () => /** @type {any} */ (events);
    api.get = /** @type {any} */ (async () => page);
    chatOpen.value = false;
    connectLive();
    const stop = followChat();
    /**
     * @param {number} [messageId] - The message the event names, if any
     * @returns {boolean} Whether the check passes for the message the event names, if any.
     */
    const announce = messageId =>
      events.dispatchEvent(
        new MessageEvent('webchat.message', {
          data: JSON.stringify({
            type: 'webchat.message',
            data: { personId: 'me', ...(messageId && { messageId }) },
          }),
        })
      );

    otherTab.reply = () => {
      page = { messages: [answer], readId: 0, unread: 1 };
      announce(answer.id);
    };
    otherTab.read = () => {
      page = { messages: [], readId: answer.id, unread: 0 };
      announce();
    };

    return () => {
      stop();
      disconnectLive();
      Object.assign(api, { get, stream });
      resetChat();
    };
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await canvas.findByRole('button', { name: 'Chat' });
    otherTab.reply();
    await canvas.findByRole('button', { name: 'Chat, 1 unread' });
    await expect(canvasElement.querySelector('.count')).toBeVisible();
    otherTab.read();
    await canvas.findByRole('button', { name: 'Chat' });
    await expect(canvasElement.querySelector('.count')).toBeNull();
  },
  render: () => html`<${ChatButton} />`,
};

/** @type {StoryObj<typeof ChatPanel>} */
export const ButtonManyUnread = {
  beforeEach: () => {
    chatMessages.value = Array.from({ length: 12 }, (_, index) =>
      message(index + 1, { text: `Answer ${index + 1}` })
    );
    chatReadId.value = 0;
    chatOpen.value = false;

    return () => {
      chatMessages.value = [];
    };
  },
  render: () => html`<${ChatButton} />`,
};

/** @type {StoryObj<typeof ChatPanel>} */
export const BuiltInChannel = {
  render: () => html`<div class="grid wide"><${WebChatCard} /></div>`,
};

/** @type {StoryObj<typeof ChatPanel>} */
export const BuiltInChannelOff = {
  beforeEach: () => {
    const before = status.value;

    status.value = /** @type {any} */ ({ chat: { enabled: false } });

    return () => {
      status.value = before;
    };
  },
  render: () => html`<div class="grid wide"><${WebChatCard} /></div>`,
};

/** @type {NonNullable<Parameters<typeof ChatPanel>[0]['composer']>} */
const pasteComposer = {
  initialText: 'Review ',
  upload: async file => ({
    id: file.name,
    kind: file.type.startsWith('image/') ? 'image' : 'file',
    name: file.name,
    mime: file.type,
    size: file.size,
  }),
  discard: async () => {},
};

/**
 * Paste into the draft without needing browser clipboard permission.
 *
 * @param {HTMLElement} canvas - Story root
 * @param {string | File[]} content - Clipboard contents
 * @returns {boolean} Whether the check passes for clipboard contents.
 */
const paste = (canvas, content) => {
  const clipboardData = new DataTransfer();
  if (typeof content === 'string') {
    clipboardData.setData('text/plain', content);
  } else {
    for (const file of content) {
      clipboardData.items.add(file);
    }
  }
  const box = within(canvas).getByRole('textbox');
  box.focus();
  return box.dispatchEvent(
    new ClipboardEvent('paste', {
      clipboardData,
      bubbles: true,
      cancelable: true,
    })
  );
};

/** @type {StoryObj<typeof ChatPanel>} */
export const PastedImage = {
  args: { composer: pasteComposer },
  play: async ({ canvasElement }) => {
    paste(canvasElement, [
      new File(['image'], 'screenshot.png', { type: 'image/png' }),
    ]);
    const notice = await within(canvasElement).findByText(
      'screenshot.png attached.'
    );
    await expect(notice).toBeInTheDocument();
    await expect(canvasElement.querySelector('.chat-chip img')).toBeVisible();
  },
};

/** @type {StoryObj<typeof ChatPanel>} */
export const PastedFiles = {
  args: { composer: pasteComposer },
  play: async ({ canvasElement }) => {
    paste(canvasElement, [
      new File(['notes'], 'notes.txt'),
      new File(['a,b'], 'data.csv'),
    ]);
    const canvas = within(canvasElement);
    const notes = await canvas.findByText('notes.txt');
    await expect(notes).toBeVisible();
    await expect(canvas.getByText('data.csv')).toBeVisible();
    await expect(
      canvas.getByText('notes.txt attached. data.csv attached.')
    ).toBeInTheDocument();
  },
};

/** @type {StoryObj<typeof ChatPanel>} */
export const LongSnippet = {
  args: { composer: pasteComposer },
  play: async ({ canvasElement }) => {
    const code = Array.from({ length: 84 }, (_, i) => `  log(${i});`).join(
      '\n'
    );
    const canvas = within(canvasElement);
    paste(canvasElement, code);
    const preview = await canvas.findByRole('button', {
      name: 'Preview Pasted text, 84 lines',
    });
    const box = /** @type {HTMLTextAreaElement} */ (
      canvas.getByRole('textbox')
    );
    await expect(box).toHaveValue('Review ');
    box.setSelectionRange(7, 7);
    preview.focus();
    await userEvent.keyboard('{Enter}');
    const dialog = await canvas.findByRole('dialog');
    await expect(dialog.querySelector('pre')?.textContent).toBe(code);
    await userEvent.click(
      canvas.getByRole('button', { name: 'Edit in message' })
    );
    await expect(box).toHaveValue(`Review ${code}`);
    await expect(box).toHaveFocus();
    await expect(preview).not.toBeInTheDocument();
    box.value = 'Review ';
    box.dispatchEvent(new Event('input', { bubbles: true }));
    paste(canvasElement, code);
  },
};

/**
 * Opens a pasted snippet and inserts it into the draft.
 *
 * @param {HTMLElement} root - Story root
 */
const editSnippet = async root => {
  const canvas = within(root);
  const preview = await canvas.findByRole('button', {
    name: /Preview Pasted text/,
  });
  await userEvent.click(preview);
  const edit = await canvas.findByRole('button', { name: 'Edit in message' });
  await userEvent.click(edit);
};

/** @type {StoryObj<typeof ChatPanel>} */
export const SnippetCaret = {
  args: { composer: { ...pasteComposer, initialText: 'startXYZ' } },
  play: async ({ canvasElement }) => {
    const box = /** @type {HTMLTextAreaElement} */ (
      within(canvasElement).getByRole('textbox')
    );
    const snippet = `${'  x \t\r\n'.repeat(21)}\ty\r  `;
    const inline = `${'  x \t\n'.repeat(21)}\ty\n  `;
    paste(canvasElement, snippet);
    box.setSelectionRange(5, 5);
    await editSnippet(canvasElement);
    await expect(box).toHaveValue(`start${inline}XYZ`);
    await expect(box.selectionStart).toBe(5 + inline.length);
    await expect(box.selectionEnd).toBe(5 + inline.length);
  },
};

const delayedSend = fn(async () => {});

/** @type {StoryObj<typeof ChatPanel>} */
export const PasteDuringSend = {
  args: { composer: pasteComposer, onSend: delayedSend },
  play: async ({ canvasElement }) => {
    const pending = /** @type {PromiseWithResolvers<void>} */ (
      Promise.withResolvers()
    );
    delayedSend.mockReturnValueOnce(pending.promise);
    const canvas = within(canvasElement);
    const box = canvas.getByRole('textbox');
    const send = canvas.getByRole('button', { name: 'Send' });
    paste(canvasElement, [new File(['first'], 'first.txt')]);
    await canvas.findByText('first.txt attached.');
    await userEvent.click(send);
    await expect(delayedSend).toHaveBeenCalledWith('Review', ['first.txt']);
    await userEvent.type(box, 'next');
    const snippet = 'x\n'.repeat(21);
    paste(canvasElement, snippet);
    await editSnippet(canvasElement);
    paste(canvasElement, [new File(['second'], 'second.txt')]);
    await canvas.findByText('second.txt attached.');
    paste(canvasElement, snippet);
    await canvas.findByText('Pasted text, 22 lines attached.');
    pending.resolve();
    await waitFor(() => expect(send).toBeEnabled());
    await expect(box).toHaveValue(`Review next${snippet}`);
    await expect(canvas.queryByText('first.txt')).toBeNull();
    await expect(canvas.getByText('second.txt')).toBeVisible();
    await expect(
      canvas.getByRole('button', { name: /Preview Pasted text/ })
    ).toBeVisible();
  },
};

/** @type {StoryObj<typeof ChatPanel>} */
export const ReopenDuringSend = {
  beforeEach: () => {
    chatCommands.value = COMMANDS;
    chatDraft.value = 'first';
    chatOpen.value = true;
    return () => {
      chatCommands.value = null;
      chatDraft.value = '';
      chatOpen.value = false;
      chatMessages.value = [];
    };
  },
  render: () => html`<${ChatDock} />`,
  play: async ({ canvasElement }) => {
    const real = globalThis.fetch;
    const pending = /** @type {PromiseWithResolvers<Response>} */ (
      Promise.withResolvers()
    );
    const request = fn(() => pending.promise);
    globalThis.fetch = request;
    const canvas = within(canvasElement);
    try {
      const initial = await canvas.findByRole('button', { name: 'Send' });
      await userEvent.click(initial);
      chatOpen.value = false;
      await waitFor(() => expect(canvas.queryByRole('textbox')).toBeNull());
      chatOpen.value = true;
      const box = await canvas.findByRole('textbox');
      const send = canvas.getByRole('button', { name: 'Send' });
      await expect(send).toBeDisabled();
      await userEvent.type(box, '{Enter}');
      await expect(request).toHaveBeenCalledTimes(1);
      await userEvent.clear(box);
      await userEvent.type(box, 'second');
      pending.resolve(
        Response.json({
          message: message(1, { direction: 'in', text: 'first' }),
        })
      );
      await waitFor(() => expect(send).toBeEnabled());
      await expect(box).toHaveValue('second');
    } finally {
      globalThis.fetch = real;
    }
  },
};

/**
 * A signed-in dashboard with a saved chat preference and a local thread.
 *
 * @param {boolean} open - Whether to restore the chat on load
 * @param {ChatMessage[]} [messages] - Thread history
 * @returns {() => () => void} Story setup and cleanup
 */
const dashboard =
  (open, messages = CONVERSATION) =>
  () => {
    const previous = status.value;
    const saved = chatPreference(OPEN_KEY);
    const real = globalThis.fetch;
    localStorage.setItem(`${OPEN_KEY}.person_story`, String(open));
    status.value = /** @type {any} */ ({
      node: { leader: true, name: 'Hive', version: '0.3.0' },
      jobs: {},
      requests: {},
      approvals: {},
      chat: { enabled: true },
    });
    chatCommands.value = COMMANDS;
    globalThis.fetch = async () => Response.json({ messages, readId: 99 });

    return () => {
      globalThis.fetch = real;
      status.value = previous;
      chatOpen.value = false;
      chatCommands.value = null;
      chatMessages.value = [];
      chatReadId.value = 0;
      if (saved === null) {
        localStorage.removeItem(`${OPEN_KEY}.person_story`);
      } else {
        localStorage.setItem(`${OPEN_KEY}.person_story`, saved);
      }
    };
  };

/** @type {StoryObj<typeof ChatPanel>} */
export const Closed = {
  parameters: { layout: 'fullscreen' },
  beforeEach: dashboard(false),
  render: () =>
    html`<${Shell}>
      <h1>Queue</h1>
      <div class="card">No queued jobs.</div>
    <//>`,
};

/** @type {StoryObj<typeof ChatPanel>} */
export const Open = {
  ...Closed,
  beforeEach: dashboard(true),
  play: async ({ canvasElement }) => {
    const box = await within(canvasElement).findByRole('textbox');
    await waitFor(() => expect(box).toHaveFocus());
  },
};

/** @type {StoryObj<typeof ChatPanel>} */
export const SheetWithCards = {
  ...Open,
  play: async ({ canvasElement }) => {
    const bubbleText = await within(canvasElement).findByText(
      /running, 2 jobs queued/
    );
    const bubble = bubbleText.closest('.chat-bubble');
    if (!bubble) {
      throw new Error('Expected an incoming chat card');
    }
    await expectSheetContrast(bubble);
  },
};

/**
 * Compare the thread to the composer after the saved panel opens.
 * @param {HTMLElement} canvasElement - Story canvas
 * @param {boolean} overflow - Whether the thread should scroll
 */
const expectThreadAlignment = async (canvasElement, overflow) => {
  const canvas = within(canvasElement);
  const scroll = await canvas.findByRole('log', { name: 'Messages' });
  const thread = scroll.querySelector('.chat-list');
  const composer = scroll.parentElement?.querySelector('.chat-composer');
  if (!thread || !composer) {
    throw new Error('Expected the thread and composer inside Chat');
  }
  await expectSheetAlignment(scroll, thread, composer, overflow);
};

/** @type {StoryObj<typeof ChatPanel>} */
export const ShortThread = {
  ...Open,
  beforeEach: dashboard(true, [CONVERSATION[0]]),
  play: ({ canvasElement }) => expectThreadAlignment(canvasElement, false),
};

/** @type {StoryObj<typeof ChatPanel>} */
export const LongThread = {
  ...Open,
  play: ({ canvasElement }) => expectThreadAlignment(canvasElement, true),
  beforeEach: dashboard(
    true,
    Array.from({ length: 40 }, (_, i) =>
      message(i + 1, {
        text: `Build ${i + 1} completed for the dashboard notification and chat layout changes.`,
        direction: i % 2 ? 'in' : 'out',
      })
    )
  ),
};

/** @type {StoryObj<typeof ChatPanel>} */
export const SwitchPanels = {
  ...Closed,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const bell = canvas.getAllByRole('button', { name: /Notifications,/ })[0];
    await userEvent.click(bell);
    const heading = await canvas.findByRole('heading', {
      name: /Notifications/,
    });
    await waitFor(() =>
      expect(heading.parentElement?.querySelector('button')).toHaveFocus()
    );
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(bell).toHaveFocus());
    await userEvent.click(canvas.getAllByRole('button', { name: 'Chat' })[0]);
    const box = await canvas.findByRole('textbox');
    await waitFor(() => expect(box).toHaveFocus());
    await userEvent.keyboard('{Alt>}n{/Alt}');
    await canvas.findByRole('heading', { name: /Notifications/ });
    await waitFor(() => expect(canvas.queryByRole('textbox')).toBeNull());
  },
};

/** @type {StoryObj<typeof ChatPanel>} */
export const NarrowSheet = {
  ...Open,
  globals: { viewport: { value: 'small' } },
};

/** @type {StoryObj<typeof ChatPanel>} */
export const OpeningReducedMotion = {
  ...Closed,
  decorators: [story => html`<div data-motion="reduce">${story()}</div>`],
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    /**
     * Finds the current toggle after the pinned tooltip is dismissed.
     * @returns {HTMLButtonElement} Finds the current toggle after the pinned tooltip is dismissed.
     */
    const button = () =>
      /** @type {HTMLButtonElement} */ (
        canvasElement.querySelector(
          matchMedia('(max-width: 900px)').matches
            ? '.topbar-chat'
            : '.sidebar .chat-button'
        )
      );
    const page = canvas.getByRole('main');
    const sidebar = /** @type {HTMLElement} */ (
      canvasElement.querySelector('.sidebar')
    );
    const rtl = getComputedStyle(sidebar).direction === 'rtl';
    const left = page.getBoundingClientRect().left;
    await userEvent.click(button());
    const box = await canvas.findByRole('textbox');
    await waitFor(() => expect(box).toHaveFocus());
    await expect(button()).toHaveAttribute('aria-expanded', 'true');
    await expect(chatPreference(OPEN_KEY)).toBe('true');
    const sheet = canvas.queryByRole('dialog');
    const panel = sheet ?? canvas.getByRole('complementary', { name: 'Chat' });
    const bounds = panel.getBoundingClientRect();
    if (sheet) {
      await expect(bounds.left).toBe(0);
      await expect(bounds.right).toBe(document.documentElement.clientWidth);
      await expect(bounds.width).toBe(window.innerWidth);
    } else {
      const pageBounds = page.getBoundingClientRect();
      if (getComputedStyle(panel).position === 'absolute') {
        await expect(pageBounds.left).toBe(left);
      } else {
        const sidebarBounds = sidebar.getBoundingClientRect();
        if (rtl) {
          await expect(bounds.right).toBe(sidebarBounds.left);
          await expect(pageBounds.right).toBe(bounds.left);
        } else {
          await expect(bounds.left).toBe(sidebarBounds.right);
          await expect(pageBounds.left).toBe(bounds.right);
        }
        await expect(pageBounds.width).toBeGreaterThanOrEqual(400);
        const edge = canvas.getByRole('separator', { name: 'Resize the chat' });
        await expect(edge).toHaveAttribute(
          'aria-valuenow',
          String(bounds.width)
        );
      }
    }
    await expect(bounds.top).toBe(0);
    await expect(bounds.height).toBe(window.innerHeight);
    await expect(getComputedStyle(panel).backgroundColor).not.toBe(
      getComputedStyle(sidebar).backgroundColor
    );
    await expect(canvasElement.scrollWidth).toBe(canvasElement.clientWidth);
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(button()).toHaveFocus());
    await expect(button()).toHaveAttribute('aria-expanded', 'false');
    await expect(chatPreference(OPEN_KEY)).toBe('false');
    await expect(page.getBoundingClientRect().left).toBe(left);
  },
};

/**
 * Checks the dock with the inline space of a classic scrollbar taken out of
 * the shell. The fixture reserves that space even in browsers with overlays.
 * @param {number} width - Viewport width in pixels
 * @param {boolean} startsScrolling - Whether the page scrolls before chat opens
 * @returns {StoryObj<typeof ChatPanel>} The dashboard story
 */
const chatWithGutter = (width, startsScrolling) => ({
  ...Closed,
  parameters: {
    layout: 'fullscreen',
    viewport: {
      options: {
        laptop: {
          name: `${width} px`,
          styles: { width: `${width}px`, height: '768px' },
        },
      },
    },
  },
  globals: { viewport: { value: 'laptop' } },
  beforeEach: () => {
    const restoreDashboard = dashboard(false)();
    const saved = chatPreference(WIDTH_KEY);
    saveChatPreference(WIDTH_KEY, '448');
    return () => {
      if (saved === null) {
        localStorage.removeItem(`${WIDTH_KEY}.person_story`);
      } else {
        saveChatPreference(WIDTH_KEY, saved);
      }
      restoreDashboard();
    };
  },
  render: () =>
    html`<div
      data-gutter-fixture
      data-motion="reduce"
      style=${startsScrolling ? 'padding-inline-end: 15px' : undefined}
    >
      <${Shell}>
        <h1>Queue</h1>
        <div
          data-page-length
          style=${startsScrolling ? 'height: 120vh' : undefined}
        >
          No queued jobs.
        </div>
      <//>
    </div>`,
  play: async ({ canvas, canvasElement }) => {
    const fixture = /** @type {HTMLElement} */ (
      canvasElement.querySelector('[data-gutter-fixture]')
    );
    const shell = /** @type {HTMLElement} */ (fixture.querySelector('.shell'));
    const page = canvas.getByRole('main');
    await userEvent.click(canvas.getByRole('button', { name: 'Chat' }));
    const dock = await canvas.findByRole('complementary', { name: 'Chat' });
    const edge = canvas.getByRole('separator', { name: 'Resize the chat' });

    if (startsScrolling) {
      await waitFor(() =>
        expect(page.getBoundingClientRect().width).toBe(shell.clientWidth - 240)
      );
      await expect(dock.getBoundingClientRect().right).toBeGreaterThan(
        page.getBoundingClientRect().left
      );
      return;
    }

    /** Verify that the remaining space and resize bounds use the same width. */
    const checkDock = async () => {
      const expected = shell.clientWidth - 240 - 400;
      await expect(dock.getBoundingClientRect().width).toBe(expected);
      await expect(page.getBoundingClientRect().width).toBe(400);
      await expect(edge).toHaveAttribute('aria-valuenow', String(expected));
      await expect(edge).toHaveAttribute('aria-valuemax', String(expected));
    };

    await waitFor(checkDock);
    const initialWidth = shell.clientWidth;
    const content = /** @type {HTMLElement} */ (
      fixture.querySelector('[data-page-length]')
    );
    fixture.style.paddingInlineEnd = '15px';
    content.style.height = '120vh';
    await expect(shell.clientWidth).toBeLessThanOrEqual(initialWidth - 15);
    await waitFor(checkDock);
    fixture.style.paddingInlineEnd = '';
    content.style.height = '';
    await expect(shell.clientWidth).toBe(initialWidth);
    await waitFor(checkDock);
  },
});

/** @type {StoryObj<typeof ChatPanel>} */
export const GutterBeforeChatAt961 = chatWithGutter(961, true);

/** @type {StoryObj<typeof ChatPanel>} */
export const GutterAfterChatAt1024 = chatWithGutter(1024, false);

/** @type {StoryObj<typeof ChatPanel>} */
export const OpeningRightToLeft = {
  ...OpeningReducedMotion,
  decorators: [
    story => html`<div dir="rtl" data-motion="reduce">${story()}</div>`,
  ],
};

/**
 * @param {string} id - Signed-in person
 * @returns {NonNullable<typeof authState.value>} The dashboard session for that person
 */
const sessionFor = id => {
  const session = structuredClone(authState.peek());
  if (!session?.user?.person) {
    throw new Error('Expected a signed-in dashboard');
  }
  session.user.person.id = id;
  return session;
};

/** @type {StoryObj<typeof ChatPanel>} */
export const SwitchAccounts = {
  render: () => html`<${ChatButton} />`,
  play: async () => {
    const previous = authState.peek();
    const get = api.get;
    const alice = sessionFor('alice');
    const bob = sessionFor('bob');
    try {
      for (const logout of [true, false]) {
        authState.value = alice;
        const controller = new AbortController();
        chatMessages.value = [message(1, { text: 'Alice' })];
        chatReadId.value = 1;
        chatDraft.value = 'Alice draft';
        chatDraftFiles.value = [
          { key: 1, name: 'private', state: 'uploading', controller },
        ];
        chatSending.value = true;
        chatCommands.value = COMMANDS;
        chatOpen.value = true;
        const late = Promise.withResolvers();
        api.get = /** @type {any} */ (async () => late.promise);
        const pending = loadChat();
        if (logout) {
          authState.value = null;
          await expect(chatMessages.value).toEqual([]);
        }
        authState.value = bob;
        api.get = /** @type {any} */ (
          async () => ({ messages: [], readId: 0 })
        );
        await loadChat();
        late.resolve({
          messages: [message(2, { text: 'Alice late' })],
          readId: 2,
        });
        await pending;
        await expect(chatMessages.value).toEqual([]);
        await expect(chatReadId.value).toBe(0);
        await expect(chatDraft.value).toBe('');
        await expect(chatDraftFiles.value).toEqual([]);
        await expect(controller.signal.aborted).toBe(true);
        await expect(chatSending.value).toBe(false);
        await expect(chatCommands.value).toBeNull();
        await expect(chatOpen.value).toBe(false);
      }
    } finally {
      api.get = get;
      authState.value = previous;
    }
  },
};

/** @type {StoryObj<typeof ChatPanel>} */
export const AccountUnread = {
  beforeEach: dashboard(false),
  render: () => html`<${ChatButton} />`,
  play: async ({ canvasElement }) => {
    const previous = authState.peek();
    const get = api.get;
    const first = Promise.withResolvers();
    try {
      authState.value = sessionFor('alice');
      chatMessages.value = [message(1, { text: 'Alice private' })];
      chatDraft.value = 'Alice draft';
      api.get = /** @type {any} */ (async () => first.promise);
      const pending = loadChat();
      authState.value = sessionFor('bob');
      api.get = /** @type {any} */ (
        async () => ({
          messages: [message(2, { text: 'Bob' })],
          readId: 0,
          unread: 21,
        })
      );
      await loadChat();
      first.resolve({
        messages: [message(3, { text: 'Alice late' })],
        readId: 3,
        unread: 0,
      });
      await pending;
      await expect(chatUnread.value).toBe(21);
      await within(canvasElement).findByRole('button', {
        name: 'Chat, 9+ unread',
      });
      await expect(chatMessages.value.map(item => item.text)).toEqual(['Bob']);
      await expect(chatDraft.value).toBe('');
      authState.value = null;
      await expect(chatMessages.value).toEqual([]);
      await expect(chatUnread.value).toBe(0);
    } finally {
      api.get = get;
      authState.value = previous;
    }
  },
};

/** @type {StoryObj<typeof ChatPanel>} */
export const AccountPreferences = {
  render: () => html`<${ChatButton} />`,
  play: async () => {
    const previous = authState.peek();
    const alice = sessionFor('alice');
    try {
      for (const next of [null, sessionFor('bob')]) {
        authState.value = alice;
        toggleChat(true);
        saveChatPreference(WIDTH_KEY, '450');
        authState.value = { ...alice };
        await expect(chatPreference(OPEN_KEY)).toBe('true');
        await expect(chatPreference(WIDTH_KEY)).toBe('450');
        localStorage.setItem(OPEN_KEY, 'true');
        localStorage.setItem(WIDTH_KEY, '450');
        authState.value = next;
        for (const key of [OPEN_KEY, WIDTH_KEY]) {
          await expect(localStorage.getItem(key)).toBeNull();
          await expect(localStorage.getItem(`${key}.alice`)).toBeNull();
          await expect(chatPreference(key)).toBeNull();
        }
      }
    } finally {
      authState.value = previous;
    }
  },
};

/** @type {StoryObj<typeof ChatPanel>} */
export const FailedAndCancelledPaste = {
  args: {
    composer: {
      ...pasteComposer,
      upload: async (file, signal) => {
        if (file.name === 'slow.txt') {
          await new Promise(resolve =>
            signal?.addEventListener('abort', resolve, { once: true })
          );
        }
        throw new Error('Upload refused.');
      },
    },
  },
  play: async ({ canvas, canvasElement }) => {
    const native = paste(canvasElement, 'inline');
    await expect(native).toBe(true);
    paste(canvasElement, [
      new File(['a'], 'slow.txt'),
      new File(['b'], 'failed.txt'),
    ]);
    const notice = await canvas.findByText(
      'failed.txt was not attached. Upload refused.'
    );
    await expect(notice).toBeInTheDocument();
    await userEvent.click(
      canvas.getByRole('button', { name: 'Remove slow.txt' })
    );
    await expect(canvas.queryByText('slow.txt')).toBeNull();
    await expect(canvas.getByText('failed.txt')).toBeVisible();
  },
};
