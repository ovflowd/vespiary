import { computed, effect, untracked } from '@preact/signals';

import { connection, subscribe } from '../live.mjs';
import { lastId, loadChat, markChatRead } from './messages.mjs';
import { chatPreference, CONVERSATION_KEY } from './preferences.mjs';
import {
  chatGeneration,
  chatMessages,
  chatOpen,
  chatUnread,
  chatWaiting,
  conversationId,
} from './state.mjs';

/** The event that tells a person's sessions their thread changed. */
const CHAT_EVENT = 'webchat.message';

/** How often an open panel asks after an answer it waits for. */
const WAIT_POLL_MS = 10_000;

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
  conversationId.value = chatPreference(CONVERSATION_KEY) ?? '';
  void loadChat();

  const unsubscribe = subscribe(CHAT_EVENT, event => {
    if (generation !== chatGeneration) {
      return;
    }
    const { messageId, conversationId: changed } = event.data ?? {};
    // Clearing takes messages away, and an empty thread starts at its end.
    if (changed === conversationId.peek() || !lastId()) {
      void loadChat();
      return;
    }
    // Without a message only the read state changed, as in another tab.
    const from = Math.max(
      0,
      Math.min(lastId(), Number(messageId ?? Infinity) - 1)
    );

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
