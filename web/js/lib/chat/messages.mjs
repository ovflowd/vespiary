import { api, ApiError } from '../api.mjs';
import { sentence } from '../format.mjs';
import { CONVERSATION_KEY, saveChatPreference } from './preferences.mjs';
import {
  conversations,
  conversationId,
  conversationVersion,
  unreadCounts,
  chatError,
  chatGeneration,
  chatLoading,
  chatMessages,
  chatOpen,
  chatReadId,
  chatUnread,
  chatWaiting,
  serverUnread,
} from './state.mjs';

/** @import { ChatMessage, ChatWait } from '../../types.d.ts' */

/** How often a node that is still starting is asked again: about half a minute. */
const START_TRIES = 15;

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;

const dayFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' });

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
 * Why a node could not answer: the chat is turned off, for which asking again
 * would not help, or its store is away.
 *
 * @param {ApiError} error - What a request threw
 * @param {'off' | 'store'} reason - The reason to look for
 * @returns {boolean} True when it is that one
 */
const hasReason = (error, reason) =>
  /** @type {{ reason?: string } | undefined} */ (error.details)?.reason ===
  reason;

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

  // The error says itself that the database is away.
  if (hasReason(error, 'store')) {
    return error;
  }

  return new Error(
    hasReason(error, 'off')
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
 * The id of the newest message loaded, 0 for none.
 *
 * @returns {number} The id
 */
export const lastId = () => chatMessages.value.at(-1)?.id ?? 0;

/**
 * Reads from the chat, quietly asking again while the node that runs it is
 * still starting.
 *
 * @template T
 * @param {() => Promise<T>} read - Sends the request
 * @returns {Promise<T>} The answer
 */
export const readWhenReady = async read => {
  const generation = chatGeneration;

  for (let left = START_TRIES; ; left -= 1) {
    try {
      const result = await read();
      return result;
    } catch (error) {
      const starting =
        error instanceof ApiError &&
        error.retryAfterSec > 0 &&
        !hasReason(error, 'off');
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
 * @returns {Promise<{ messages: ChatMessage[], conversations?:{id:string,title:string}[],conversationId?:string,counts?:Record<string,number>,readId: number, unread: number, waiting?: ChatWait | null }>}
 * The page
 */
const readPage = after => {
  const params = new URLSearchParams();
  if (after !== undefined) {
    params.set('after', String(after));
  }
  if (conversationId.peek()) {
    params.set('conversationId', conversationId.peek());
  }
  return params.size
    ? api.get(`/messaging/web/messages?${params}`)
    : api.get('/messaging/web/messages');
};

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
  const version = conversationVersion.peek();
  const first = after === undefined && conversations.value.length === 0;
  reads += 1;
  const turn = reads;
  /** A different person, conversation or newer page supersedes this one.
   * @returns {boolean} Whether to discard the result
   */
  const stale = () =>
    generation !== chatGeneration ||
    version !== conversationVersion.peek() ||
    turn < newestRead;

  if (first) {
    chatLoading.value = true;
  }

  try {
    const answer = await readWhenReady(() => readPage(after));

    if (stale()) {
      return;
    }
    if (answer.conversationId && answer.conversations) {
      conversations.value = answer.conversations;
      conversationId.value = answer.conversationId;
    }
    unreadCounts.value = answer.counts ?? {};
    chatMessages.value =
      after === undefined
        ? answer.messages
        : mergeMessages(chatMessages.value, answer.messages);
    chatReadId.value = Math.max(chatReadId.value, answer.readId);

    newestRead = turn;
    serverUnread.value = answer.unread;
    chatWaiting.value = answer.waiting ?? null;
    chatError.value = null;
  } catch (error) {
    if (stale()) {
      return;
    }
    if (
      error instanceof ApiError &&
      error.status === 404 &&
      conversationId.peek()
    ) {
      await switchChat('');
      return;
    }
    chatError.value = /** @type {Error} */ (error);
  } finally {
    if (!stale()) {
      chatLoading.value = false;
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
  const version = conversationVersion.peek();
  const answer = await api.post('/messaging/web/messages', {
    text,
    uploads,
    conversationId: conversationId.peek() || undefined,
  });

  if (generation === chatGeneration && version === conversationVersion.peek()) {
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
    const answer = await api.post('/messaging/web/read', {
      messageId: newest,
      conversationId: conversationId.peek() || undefined,
    });
    if (generation === chatGeneration && chatReadId.peek() === newest) {
      serverUnread.value = answer.unread;
    }
  } catch {
    // Read state is a convenience; the next look marks it again.
  }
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

/**
 * Start a fresh page and invalidate pending reads, including after a clear.
 * The draft stays with the person: it is not sent yet.
 * @param {string} id - Selected conversation
 * @returns {Promise<void>}
 */
export const switchChat = async id => {
  conversationVersion.value += 1;
  conversationId.value = id;
  saveChatPreference(CONVERSATION_KEY, id);
  chatMessages.value = [];
  chatReadId.value = 0;
  chatWaiting.value = null;
  serverUnread.value = null;
  chatLoading.value = true;
  await loadChat();
};
