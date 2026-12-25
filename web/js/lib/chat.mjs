export { textOfMarkdown as plainText } from '../components/markdown/parse.mjs';
export { chatPaste, snippetLines } from './chat-paste.mjs';
import { computed, effect, signal, untracked } from '@preact/signals';

import { api, ApiError } from './api.mjs';
import { unreadOf } from './conversation.mjs';
import { sentence } from './format.mjs';
import { connection, subscribe } from './live.mjs';
import { rights } from './rights.mjs';
import { authState } from './session.mjs';
import { status } from './status.mjs';
import { readPreference, writePreference } from './storage.mjs';

/** @import { ChatCommand, ChatFile, ChatMessage, ChatWait } from '../types.d.ts' */

/** The event that tells a person's sessions their thread changed. */
const CHAT_EVENT = 'webchat.message';

/** Where the panel's width is kept between visits. */
export const WIDTH_KEY = 'vespiary.chat.width';

/** The panel's narrowest and default widths, in pixels. */
export const MIN_WIDTH = 320;
export const DEFAULT_WIDTH = 448;

/** The share of the window the panel may take at most. */
const MAX_SHARE = 0.6;

/** How often an open panel asks after an answer it waits for. */
const WAIT_POLL_MS = 10_000;

/** How often a node that is still starting is asked again: about half a minute. */
const START_TRIES = 15;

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

/** The answer the orchestrator still owes, if any. */
export const chatWaiting = signal(/** @type {ChatWait | null} */ (null));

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

/** Unread answers in the loaded thread. */
const serverUnread = signal(/** @type {number|null} */ (null));
export const chatUnread = computed(
  () => serverUnread.value ?? unreadOf(chatMessages.value, chatReadId.value)
);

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
 * Whether a refusal says that the chat is turned off.
 *
 * @param {ApiError} error - What a request threw
 * @returns {boolean} True when asking again would not help
 */
const isOff = error =>
  /** @type {{ reason?: string } | undefined} */ (error.details)?.reason ===
  'off';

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

  return new Error(
    isOff(error)
      ? 'The dashboard chat is turned off.'
      : 'Chat runs on the cluster leader. Open the dashboard there.'
  );
};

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
  chatWaiting.value = null;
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
      writePreference(key, null);
      if (preferenceOwner) {
        writePreference(`${key}.${preferenceOwner}`, null);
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
  preferenceOwner ? readPreference(`${key}.${preferenceOwner}`) : null;

/**
 * Save a panel preference for the current person.
 * @param {string} key - Preference name
 * @param {string} value - New value
 * @returns {void}
 */
export const saveChatPreference = (key, value) => {
  if (preferenceOwner) {
    writePreference(`${key}.${preferenceOwner}`, value);
  }
};

/**
 * Reads from the chat, quietly asking again while the node that runs it is
 * still starting.
 *
 * @template T
 * @param {() => Promise<T>} read - Sends the request
 * @returns {Promise<T>} The answer
 */
const readWhenReady = async read => {
  const generation = chatGeneration;

  for (let left = START_TRIES; ; left -= 1) {
    try {
      return await read();
    } catch (error) {
      const starting =
        error instanceof ApiError && error.retryAfterSec > 0 && !isOff(error);
      if (!starting || left === 0) {
        throw error;
      }

      const ms = error.retryAfterSec * 1000;
      await new Promise(resolve => setTimeout(resolve, ms));
      if (generation !== chatGeneration) {
        throw error;
      }
    }
  }
};

/**
 * One page of the thread.
 *
 * @param {number | undefined} after - Only what came after this message
 * @returns {Promise<{ messages: ChatMessage[], readId: number, unread: number, waiting?: ChatWait | null }>}
 * The page
 */
const readPage = after =>
  after === undefined
    ? api.get('/messaging/web/messages')
    : api.get(`/messaging/web/messages?after=${after}`);

/** Numbers the reads, so an answer that arrives late is not taken as current. */
let reads = 0;
let newestRead = 0;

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
  reads += 1;
  const turn = reads;

  if (first) {
    chatLoading.value = true;
  }

  try {
    const answer = await readWhenReady(() => readPage(after));

    if (generation !== chatGeneration) {
      return;
    }
    chatMessages.value =
      after === undefined
        ? answer.messages
        : mergeMessages(chatMessages.value, answer.messages);
    chatReadId.value = Math.max(chatReadId.value, answer.readId);
    if (turn > newestRead) {
      newestRead = turn;
      serverUnread.value = answer.unread;
      chatWaiting.value = answer.waiting ?? null;
    }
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
    const answer = await readWhenReady(() =>
      api.get('/messaging/web/commands')
    );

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
  saveChatPreference(OPEN_KEY, String(open));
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
 * Reads again from the person's latest message, whose received mark and wait
 * change without a new message.
 *
 * @returns {void}
 */
const refreshWait = () => {
  const mine = chatMessages
    .peek()
    .findLast(message => message.direction === 'in');

  if (connection.peek() !== 'offline' && !document.hidden) {
    void loadChat(Math.max(0, (mine?.id ?? lastId()) - 1));
  }
};

/**
 * Keeps an open panel's wait current: why an answer is late changes with the
 * orchestrator, not with the thread.
 *
 * @param {number} generation - The session it belongs to
 * @returns {() => void} Stops asking
 */
const followWait = generation => {
  const waits = computed(() => chatOpen.value && chatWaiting.value !== null);

  return effect(() => {
    if (generation !== chatGeneration || !waits.value) {
      return undefined;
    }

    // The read itself changes the thread; following that would never end.
    untracked(refreshWait);
    const timer = setInterval(refreshWait, WAIT_POLL_MS);

    return () => clearInterval(timer);
  });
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
    // Without a message only the read state changed, as in another tab.
    const messageId = Number(event.data?.messageId ?? Infinity);
    const from = Math.max(0, Math.min(lastId(), messageId - 1));

    void loadChat(from);
  });
  const stopWaiting = followWait(generation);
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
    stopWaiting();
    stopReconnect();
    stopRead();
  };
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
