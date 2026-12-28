import { computed, signal } from '@preact/signals';

import { unreadOf } from '../conversation.mjs';
import { rights } from '../rights.mjs';
import { authState } from '../session.mjs';
import { status } from '../status.mjs';

/** @import { ChatCommand, ChatFile, ChatMessage, ChatWait } from '../../types.d.ts' */

/** Whether the panel is open. */
export const chatOpen = signal(false);
export const inboxOpen = signal(false);

export const conversations = signal(
  /** @type {{id:string,title:string}[]} */ ([])
);
export const conversationId = signal('');
export const conversationVersion = signal(0);
export const unreadCounts = signal(/** @type {Record<string,number>} */ ({}));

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

/** Unread answers in the loaded thread. */
export const serverUnread = signal(/** @type {number|null} */ (null));
export const chatUnread = computed(
  () => serverUnread.value ?? unreadOf(chatMessages.value, chatReadId.value)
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
 * Whether the signed-in person may attach files: owners, approvers and people
 * whose group may approve.
 *
 * @returns {boolean} True when Attach shows
 */
export const chatCanAttach = () => status.value?.chat?.files ?? false;

/** Invalidates asynchronous work from a previous session. */
export let chatGeneration = 0;

/**
 * Drop every trace of the previous thread.
 * @returns {void}
 */
export const resetChat = () => {
  chatGeneration += 1;
  chatOpen.value = false;
  conversations.value = [];
  conversationId.value = '';
  unreadCounts.value = {};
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
