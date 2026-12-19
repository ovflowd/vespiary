import { computed, effect, signal } from '@preact/signals';

import { api, ApiError } from './api.mjs';
import { connection, subscribe } from './live.mjs';
import { rights } from './rights.mjs';
import { authState } from './session.mjs';
import { status } from './status.mjs';

/** @import { ChatCommand, ChatFile, ChatMessage } from '../types.d.ts' */

/** The event that tells a person's sessions their thread changed. */
const CHAT_EVENT = 'webchat.message';

/** Where the panel's width is kept between visits. */
export const WIDTH_KEY = 'vespiary.chat.width';

/** The panel's narrowest and default widths, in pixels. */
export const MIN_WIDTH = 320;
export const DEFAULT_WIDTH = 416;

/** The share of the window the panel may take at most. */
const MAX_SHARE = 0.6;

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;

const dayFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' });

export const OPEN_KEY = 'vespiary.chat.open';

/** Whether the panel is open. */
export const chatOpen = signal(false);
export const inboxOpen = signal(false);

/** The person's thread, oldest first. */
export const chatMessages = signal(/** @type {ChatMessage[]} */ ([]));

/** The last message the person read. */
export const chatReadId = signal(0);

/** Whether the thread is loading for the first time. */
export const chatLoading = signal(false);

/** Why the thread could not be loaded, if it could not. */
export const chatError = signal(/** @type {Error | null} */ (null));

/** The commands the person may run, once loaded. */
export const chatCommands = signal(/** @type {ChatCommand[] | null} */ (null));

/** What the person typed and has not sent; kept while the panel is closed. */
export const chatDraft = signal('');

/** An outstanding send survives closing and reopening the panel. */
export const chatSending = signal(false);

/** The files attached to the draft, uploading or ready. */
export const chatDraftFiles = signal(/** @type {ChatFile[]} */ ([]));

/**
 * Forgets the draft, stopping its uploads, as when the person signs out.
 *
 * @returns {void}
 */
export const clearChatDraft = () => {
  for (const file of chatDraftFiles.value) {
    file.controller?.abort();
  }

  chatDraft.value = '';
  chatDraftFiles.value = [];
};

/**
 * Merges messages into a thread: a known id takes the newer copy (a received
 * mark), the rest are added, and the thread stays in id order.
 *
 * @param {ChatMessage[]} current - The thread so far
 * @param {ChatMessage[]} incoming - Messages read from the server
 * @returns {ChatMessage[]} The merged thread
 */
export const mergeMessages = (current, incoming) => {
  if (incoming.length === 0) {
    return current;
  }

  const byId = new Map(current.map(message => [message.id, message]));

  for (const message of incoming) {
    byId.set(message.id, message);
  }

  return [...byId.values()].toSorted((a, b) => a.id - b.id);
};

/**
 * How many answers came after the last message read.
 *
 * @param {ChatMessage[]} messages - The thread
 * @param {number} readId - The last message read
 * @returns {number} The unread answers
 */
export const unreadOf = (messages, readId) =>
  messages.filter(message => message.direction === 'out' && message.id > readId)
    .length;

/** Unread answers in the loaded thread. */
const serverUnread = signal(/** @type {number|null} */ (null));
export const chatUnread = computed(
  () => serverUnread.value ?? unreadOf(chatMessages.value, chatReadId.value)
);

/**
 * Whether the orchestrator owes the person an answer: their last message is
 * newer than its last one.
 *
 * @param {ChatMessage[]} messages - The thread
 * @returns {boolean} True while it works on an answer
 */
export const awaitingAnswer = messages => {
  const last = messages.at(-1);

  return Boolean(last && last.direction === 'in' && last.receivedAt);
};

/**
 * The commands that complete what the person typed: only while the text is a
 * slash and the start of a command name.
 *
 * @param {string} text - The composer's text
 * @param {ChatCommand[]} commands - The commands they may run
 * @returns {ChatCommand[]} The matching commands, in order
 */
export const matchCommands = (text, commands) => {
  const typed = /^\/([a-z-]*)$/i.exec(text);

  if (!typed) {
    return [];
  }

  const prefix = (typed[1] ?? '').toLowerCase();

  return commands.filter(command => command.name.startsWith(prefix));
};

/**
 * Says when a refused message may be sent again.
 *
 * @param {unknown} error - What sending threw
 * @param {number} [now] - The current time
 * @returns {string | null} The sentence, or null for another error
 */
export const rateLimitText = (error, now = Date.now()) => {
  if (!(error instanceof ApiError) || error.status !== 429) {
    return null;
  }

  const retryAt = /** @type {{ retryAt?: number } | undefined} */ (
    error.details
  )?.retryAt;
  const minutes = Math.max(
    1,
    Math.ceil(((retryAt ?? now + MINUTE_MS) - now) / MINUTE_MS)
  );

  return `Too many messages. Try again in ${minutes} min.`;
};

/**
 * The panel's width, kept inside its bounds for the window.
 *
 * @param {number} width - The wanted width
 * @param {number} windowWidth - The window's width
 * @returns {number} The width to use
 */
export const clampWidth = (width, windowWidth) =>
  Math.round(
    Math.min(
      Math.max(width, MIN_WIDTH),
      Math.max(MIN_WIDTH, windowWidth * MAX_SHARE)
    )
  );

/**
 * Whether the signed-in caller has a chat: a person who may ask or request,
 * on the node that runs it (the leader), while it is on.
 *
 * @returns {boolean} True when the chat button shows
 */
export const chatAvailable = () => {
  const person = authState.value?.user?.person;
  const { actions } = rights.value;
  const leader = status.value?.node?.leader ?? false;
  const enabled = status.value?.chat?.enabled ?? false;

  return (
    Boolean(person) &&
    leader &&
    enabled &&
    (actions.includes('ask') || actions.includes('request'))
  );
};

/**
 * Whether the signed-in person may attach files: owners and approvers.
 *
 * @returns {boolean} True when Attach shows
 */
export const chatCanAttach = () => status.value?.chat?.files ?? false;

/**
 * Why the thread could not be loaded, in a sentence: the chat turned off, or
 * this node not running it.
 *
 * @param {Error | null} error - What loading threw
 * @returns {Error | null} The error to show
 */
export const chatLoadError = error => {
  if (!(error instanceof ApiError) || error.status !== 503) {
    return error;
  }

  const off =
    /** @type {{ reason?: string } | undefined} */ (error.details)?.reason ===
    'off';

  return new Error(
    off
      ? 'The dashboard chat is turned off.'
      : 'Chat runs on the cluster leader. Open the dashboard there.'
  );
};

/**
 * A server sentence as the panel shows it: a capital first and a full stop.
 *
 * @param {string} text - The sentence
 * @returns {string} The sentence, tidied
 */
export const sentence = text => {
  const trimmed = text.trim();

  if (!trimmed) {
    return trimmed;
  }

  const capital = `${trimmed.charAt(0).toUpperCase()}${trimmed.slice(1)}`;

  return /[.!?…]$/.test(capital) ? capital : `${capital}.`;
};

/**
 * Markdown as a screen reader should hear it: the text without the marks.
 *
 * @param {string} markdown - The Markdown
 * @returns {string} The plain text
 */
export const plainText = markdown =>
  markdown
    .replaceAll(/```[^\n]*\n?/g, '')
    .replaceAll(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replaceAll(/^\s{0,3}(?:#{1,6}\s+|>\s?|[-*+]\s+)/gm, '')
    .replaceAll(/(\*\*|__|~~|`|\*)(?=\S)([^]*?\S)\1/g, '$2')
    .replaceAll(/\s+/g, ' ')
    .trim();

/**
 * The day a message was sent, as the separator above it says it.
 *
 * @param {number} at - When it was sent
 * @param {number} [now] - The current time
 * @returns {string} Today, Yesterday or the date
 */
export const dayLabel = (at, now = Date.now()) => {
  const start = new Date(now).setHours(0, 0, 0, 0);

  if (at >= start) {
    return 'Today';
  }

  if (at >= start - DAY_MS) {
    return 'Yesterday';
  }

  return dayFormat.format(at);
};

/**
 * Whether two times fall on the same local day.
 *
 * @param {number} a - One time
 * @param {number} b - The other
 * @returns {boolean} True when they do
 */
export const sameDay = (a, b) =>
  new Date(a).toDateString() === new Date(b).toDateString();

/**
 * Whether the screen is touched rather than pointed at: no focus on open, so
 * the keyboard does not cover the thread, and Enter adds a line.
 *
 * @returns {boolean} True on a touch screen
 */
export const coarsePointer = () =>
  typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches;

/** Whether the browser sizes the text box to its text (`field-sizing`). */
const SIZES_ITSELF =
  typeof CSS !== 'undefined' && CSS.supports('field-sizing', 'content');

/**
 * Fits the text box's height to its text, up to its CSS max-height, where
 * the browser does not.
 *
 * @param {HTMLTextAreaElement | null | undefined} box - The text box
 * @returns {void}
 */
export const fitHeight = box => {
  if (SIZES_ITSELF || !box) {
    return;
  }

  box.style.height = 'auto';
  box.style.height = `${box.scrollHeight}px`;
};

/**
 * The shortcut that opens the chat, as this computer's keyboard says it.
 *
 * @param {string} [platform] - The platform, `navigator`'s by default
 * @returns {string} The shortcut
 */
export const shortcutLabel = (
  platform = typeof navigator === 'undefined' ? '' : navigator.platform
) => (/mac|iphone|ipad/i.test(platform) ? '⌘⇧.' : 'Ctrl+Shift+.');

/**
 * The id of the newest message loaded, 0 for none.
 *
 * @returns {number} The id
 */
const lastId = () => chatMessages.value.at(-1)?.id ?? 0;

/** Invalidates asynchronous work from a previous session. */
export let chatGeneration = 0;

/**
 * Drop every trace of the previous thread.
 * @returns {void}
 */
export const resetChat = () => {
  chatGeneration += 1;
  chatOpen.value = false;
  clearChatDraft();
  chatMessages.value = [];
  chatReadId.value = 0;
  serverUnread.value = null;
  chatLoading.value = false;
  chatSending.value = false;
  chatCommands.value = null;
  chatError.value = null;
};

export const chatIdentity = computed(() => {
  const user = authState.value?.user;
  return JSON.stringify([user?.person?.id, user?.credentialId, user?.rights]);
});
let preferenceOwner = /** @type {string | undefined} */ (undefined);

chatIdentity.subscribe(() => {
  resetChat();
  if (typeof window !== 'undefined') {
    for (const key of [OPEN_KEY, WIDTH_KEY]) {
      localStorage.removeItem(key);
      if (preferenceOwner) {
        localStorage.removeItem(`${key}.${preferenceOwner}`);
      }
    }
  }
  preferenceOwner = authState.peek()?.user?.person?.id;
});

/**
 * Read a panel preference for the current person.
 * @param {string} key - Preference name
 * @returns {string | null} Saved value
 */
export const chatPreference = key =>
  preferenceOwner ? localStorage.getItem(`${key}.${preferenceOwner}`) : null;

/**
 * Save a panel preference for the current person.
 * @param {string} key - Preference name
 * @param {string} value - New value
 * @returns {void}
 */
export const saveChatPreference = (key, value) => {
  if (preferenceOwner) {
    localStorage.setItem(`${key}.${preferenceOwner}`, value);
  }
};

/**
 * One page of the thread.
 *
 * @param {number | undefined} after - Only what came after this message
 * @returns {Promise<{ messages: ChatMessage[], readId: number,unread:number }>} The page
 */
const readPage = after =>
  after === undefined
    ? api.get('/messaging/web/messages')
    : api.get(`/messaging/web/messages?after=${after}`);

/**
 * Reads the thread: the newest page first, then what came after a given
 * message.
 *
 * @param {number} [after] - Read only what came after this message
 * @returns {Promise<void>}
 */
export const loadChat = async after => {
  const generation = chatGeneration;
  const first = chatMessages.value.length === 0 && after === undefined;

  if (first) {
    chatLoading.value = true;
  }

  try {
    const answer = await readPage(after);

    if (generation !== chatGeneration) {
      return;
    }
    chatMessages.value =
      after === undefined
        ? answer.messages
        : mergeMessages(chatMessages.value, answer.messages);
    serverUnread.value = answer.unread;
    chatReadId.value = Math.max(chatReadId.value, answer.readId);
    chatError.value = null;
  } catch (error) {
    if (generation !== chatGeneration) {
      return;
    }
    chatError.value = /** @type {Error} */ (error);
  } finally {
    if (generation === chatGeneration) {
      chatLoading.value = false;
    }
  }
};

/**
 * Loads the commands for the composer's suggestions, once.
 *
 * @returns {Promise<void>}
 */
export const loadCommands = async () => {
  const generation = chatGeneration;
  if (chatCommands.value) {
    return;
  }

  try {
    const answer = await api.get('/messaging/web/commands');

    if (generation === chatGeneration) {
      chatCommands.value = answer.commands;
    }
  } catch {
    if (generation === chatGeneration) {
      chatCommands.value = [];
    }
  }
};

/**
 * Sends what the person wrote, with the uploads for it.
 *
 * @param {string} text - The text
 * @param {string[]} uploads - The upload ids
 * @returns {Promise<void>}
 */
export const sendChat = async (text, uploads) => {
  const generation = chatGeneration;
  const answer = await api.post('/messaging/web/messages', { text, uploads });

  if (generation === chatGeneration) {
    chatMessages.value = mergeMessages(chatMessages.value, [answer.message]);
  }
};

/**
 * Uploads a file for the next message.
 *
 * @param {File} file - The file
 * @param {AbortSignal} [abort] - Cancels the upload
 * @returns {Promise<{ id: string, kind: string, name: string, mime: string, size: number }>}
 * The stored upload
 */
export const uploadChatFile = (file, abort) =>
  api.put('/messaging/web/uploads', file, {
    headers: { 'x-file-name': encodeURIComponent(file.name) },
    signal: abort,
  });

/**
 * Deletes an upload taken off before sending.
 *
 * @param {string} id - The upload
 * @returns {Promise<void>}
 */
export const deleteChatUpload = async id => {
  try {
    await api.del(`/messaging/web/uploads/${encodeURIComponent(id)}`);
  } catch {
    // The hourly cleanup deletes it anyway.
  }
};

/**
 * Opens or closes the panel.
 *
 * @param {boolean} [open] - Open or close; toggles without
 * @returns {void}
 */
export const toggleChat = (open = !chatOpen.value) => {
  chatOpen.value = open;
  if (open) {
    inboxOpen.value = false;
  }
};

/**
 * Marks the thread read while the person can see it: the panel open and the
 * page shown.
 *
 * @returns {Promise<void>}
 */
export const markChatRead = async () => {
  const newest = lastId();
  const visible =
    typeof document === 'undefined' || document.visibilityState === 'visible';

  if (
    !chatOpen.value ||
    !visible ||
    chatUnread.value === 0 ||
    newest <= chatReadId.peek()
  ) {
    return;
  }

  const generation = chatGeneration;
  chatReadId.value = newest;
  serverUnread.value = 0;

  try {
    const answer = await api.post('/messaging/web/read', { messageId: newest });
    if (generation === chatGeneration && chatReadId.peek() === newest) {
      serverUnread.value = answer.unread;
    }
  } catch {
    // Read state is a convenience; the next look marks it again.
  }
};

/**
 * Follows the thread for the signed-in person: loads it, reads what each
 * chat event announces, reads again after the stream reconnects, and marks it
 * read while it is shown.
 *
 * @returns {() => void} Stops following
 */
export const followChat = () => {
  const generation = chatGeneration;
  void loadChat();

  const unsubscribe = subscribe(CHAT_EVENT, event => {
    if (generation !== chatGeneration) {
      return;
    }
    const messageId = Number(event.data?.messageId ?? 0);
    const from = Math.max(0, Math.min(lastId(), messageId - 1));

    void loadChat(from);
  });
  let wasOpen = connection.value === 'open';
  const stopReconnect = effect(() => {
    const open = connection.value === 'open';

    if (generation === chatGeneration && open && !wasOpen) {
      void loadChat();
    }

    wasOpen = open;
  });
  const stopRead = effect(() => {
    if (
      generation === chatGeneration &&
      chatOpen.value &&
      chatUnread.value > 0
    ) {
      void markChatRead();
    }
  });

  return () => {
    unsubscribe();
    stopReconnect();
    stopRead();
  };
};

/**
 * Counts clipboard lines without allocating a string per line.
 *
 * @param {string} text - Clipboard text
 * @returns {number} Lines, including a final empty one
 */
export const snippetLines = text => {
  const newline = /\r\n?|\n/g;
  let lines = 1;
  while (newline.test(text)) {
    lines += 1;
  }
  return lines;
};

/**
 * Prefer files over their clipboard text representations. Some browsers
 * expose screenshots only through items.
 *
 * @param {DataTransfer} data - Clipboard contents
 * @returns {{files: File[], snippet?: string}} Empty for native inline paste
 */
export const chatPaste = data => {
  const files = Array.from(data.files ?? []);
  if (!files.length) {
    for (const item of Array.from(data.items ?? [])) {
      const file = item.kind === 'file' && item.getAsFile();
      if (file) {
        files.push(file);
      }
    }
  }
  if (files.length) {
    return { files };
  }

  const snippet = data.getData('text/plain');
  if (snippet.length > 1000 || snippetLines(snippet) > 20) {
    return {
      files: [new File([snippet], 'pasted.txt', { type: 'text/plain' })],
      snippet,
    };
  }
  return { files };
};

/**
 * Why sending or uploading failed, in a sentence.
 *
 * @param {unknown} error - What it threw
 * @returns {string} The sentence
 */
export const failureText = error =>
  rateLimitText(error) ??
  (sentence(/** @type {Error} */ (error)?.message ?? '') || 'Failed.');
