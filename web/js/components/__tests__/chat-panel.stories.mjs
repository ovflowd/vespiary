import { ApiError } from '../../lib/api.mjs';
import { chatMessages, chatOpen, chatReadId } from '../../lib/chat.mjs';
import { html } from '../../lib/html.mjs';
import { status } from '../../lib/status.mjs';
import { Composer } from '../chat/composer.mjs';
import { ChatMessageItem } from '../chat/message.mjs';
import { ChatButton, ChatDock, ChatPanel } from '../chat/panel.mjs';
import { Announcer, ThreadItems } from '../chat/thread.mjs';
import { WebChatCard } from '../chat/web-card.mjs';
import { Modal } from '../dialog.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */
/** @import { ChatFile, ChatMessage } from '../../types.d.ts' */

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

const PROGRESS = [
  message(1, {
    kind: 'progress',
    text: '- Job `a1b2c3` started on node-2\n- Job `a1b2c3` pushed `docs/rebuild`\n- Job `a1b2c3` succeeded in 4 min',
  }),
  message(2, { kind: 'notice', text: 'The daily brief moved to 09:00.' }),
];

const APPROVAL = [
  message(1, {
    kind: 'approval',
    text: 'Approval needed: deploy acme-web',
    parts: [{ type: 'approval', ref: 'R2DN' }],
  }),
];

const PENDING_DEPLOY = {
  id: 'ap_demo',
  ref: 'R2DN',
  kind: 'deploy',
  summary: 'Deploy **acme-web** `v4.18.0` to production.',
  detail: { project: 'acme-web', version: 'v4.18.0' },
  requestedBy: 'token:orchestrator:east',
  sessionId: null,
  jobId: null,
  state: 'pending',
  decidedBy: null,
  decidedVia: null,
  createdAt: NOW - 2 * MINUTE,
  expiresAt: NOW + 8 * MINUTE,
  decidedAt: null,
};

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

/**
 * Answers the dashboard's reads for the approval card: the approval itself,
 * and nothing for its projects and jobs.
 *
 * @returns {() => void} Puts the real fetch back
 */
const fakeApprovals = () => {
  const real = globalThis.fetch;

  globalThis.fetch = async input => {
    const url = String(input);
    /** @type {unknown} */
    let body = { jobs: [] };

    if (url.includes('/approvals/')) {
      body = PENDING_DEPLOY;
    } else if (url.includes('/projects')) {
      body = { projects: [{ id: 'p_demo', name: 'acme-web' }] };
    }

    return new Response(JSON.stringify(body), {
      headers: { 'content-type': 'application/json' },
    });
  };

  return () => {
    globalThis.fetch = real;
  };
};

/** @type {Meta<typeof ChatPanel>} */
export default {
  title: 'Chat/ChatPanel',
  component: ChatPanel,
  subcomponents: {
    Composer,
    ChatMessageItem,
    ChatDock,
    ChatButton,
    WebChatCard,
    Announcer,
    ThreadItems,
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
export const Empty = {};

/** @type {StoryObj<typeof ChatPanel>} */
export const Conversation = { args: { messages: CONVERSATION } };

/** @type {StoryObj<typeof ChatPanel>} */
export const Attachments = { args: { messages: ATTACHMENTS } };

/** @type {StoryObj<typeof ChatPanel>} */
export const Days = { args: { messages: DAYS, now: NOW } };

/** @type {StoryObj<typeof ChatPanel>} */
export const Working = { args: { messages: WORKING } };

/**
 * A member, who may ask but not attach files: no Attach, and no word of
 * files.
 *
 * @type {StoryObj<typeof ChatPanel>}
 */
export const Member = { args: { canAttach: false } };

/** @type {StoryObj<typeof ChatPanel>} */
export const ProgressAndNotice = { args: { messages: PROGRESS } };

/** @type {StoryObj<typeof ChatPanel>} */
export const PendingApproval = {
  args: { messages: APPROVAL },
  beforeEach: fakeApprovals,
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
    html`<${Modal}
      open=${true}
      title="Chat"
      onClose=${() => {}}
      class="chat-sheet"
      ><${ChatPanel} ...${args}
    /><//>`,
};

/** @type {StoryObj<typeof ChatPanel>} */
export const ButtonWithUnread = {
  beforeEach: () => {
    chatMessages.value = CONVERSATION;
    chatReadId.value = 2;
    chatOpen.value = false;

    return () => {
      chatMessages.value = [];
      chatReadId.value = 0;
    };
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
