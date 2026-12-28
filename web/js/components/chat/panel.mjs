import { useLayoutEffect, useRef, useState } from 'preact/hooks';

import { api } from '../../lib/api.mjs';
import {
  chatLoadError,
  loadChat,
  mergeMessages,
  sendChat,
} from '../../lib/chat/messages.mjs';
import {
  chatPreference,
  saveChatPreference,
  clampWidth,
  DEFAULT_WIDTH,
  MIN_WIDTH,
  shortcutLabel,
  toggleChat,
  WIDTH_KEY,
} from '../../lib/chat/preferences.mjs';
import {
  conversationId,
  conversationVersion,
  unreadCounts,
  chatCanAttach,
  chatCommands,
  chatDraft,
  chatDraftFiles,
  chatError,
  chatLoading,
  chatMessages,
  chatOpen,
  inboxOpen,
  chatSending,
  chatUnread,
  chatWaiting,
} from '../../lib/chat/state.mjs';
import { inConversation } from '../../lib/conversation.mjs';
import { classes, html } from '../../lib/html.mjs';
import { connection } from '../../lib/live.mjs';
import { readMore } from '../../lib/paging.mjs';
import { IconButton } from '../buttons/icon-button.mjs';
import { Icon } from '../icons.mjs';
import { PagingFooter, usePrepend } from '../paging.mjs';
import { SideSheet } from '../side-sheet.mjs';
import { SkeletonRow } from '../skeleton.mjs';
import { Empty } from '../ui/empty.mjs';
import { ErrorNotice } from '../ui/error-notice.mjs';
import { Composer } from './composer.mjs';
import { ConversationControls } from './conversations.mjs';
import {
  useNarrow,
  useDockTransition,
  toggleFromOpener,
  useOpenFocus,
} from './dock.mjs';
import { uploadUrl } from './message.mjs';
import {
  Announcer,
  ThreadItems,
  useDropZone,
  useStickToBottom,
} from './thread.mjs';

/** @import { ChatCommand, ChatMessage, ChatWait, Markup } from '../../types.d.ts' */

/** How far an arrow key moves the panel's edge, in pixels. */
const RESIZE_STEP = 16;

/** The shortcut that opens and closes the panel, as `aria-keyshortcuts` says it. */
const CHAT_SHORTCUT = 'Control+Shift+Period';

/** The open panel's id, for the chat button's `aria-controls`. */
const DOCK_ID = 'chat-dock';

/** The most unread answers the button counts; more show as 9+. */
const UNREAD_CAP = 9;

/** @returns {number} Page width excluding the fixed desktop sidebar */
const usableWidth = () => {
  const sidebar = document.querySelector('.shell > .sidebar');
  const occupied =
    sidebar && getComputedStyle(sidebar).position !== 'fixed'
      ? sidebar.getBoundingClientRect().width
      : 0;
  return document.documentElement.clientWidth - occupied;
};

/**
 * The edge that resizes the panel, by pointer or by the arrow keys, Home and
 * End.
 *
 * @param {{ width: number, onResize: (width: number) => void }} props - The
 * width, and what sets it
 * @returns {Markup} The separator
 */
const ResizeHandle = ({ width, onResize }) => {
  const max = clampWidth(Number.MAX_SAFE_INTEGER, usableWidth());

  /** @param {PointerEvent} event - The press on the edge */
  const onPointerDown = event => {
    event.preventDefault();
    const handle = /** @type {HTMLElement} */ (event.currentTarget);
    const start = event.clientX;
    const direction = getComputedStyle(handle).direction === 'rtl' ? -1 : 1;
    /**
     * @param {PointerEvent} move - The pointer moving
     * @returns {void} No return value.
     */
    const onMove = move =>
      onResize(
        clampWidth(width + direction * (move.clientX - start), usableWidth())
      );
    handle.setPointerCapture(event.pointerId);

    /** Stops following the pointer. */
    const onUp = () => {
      handle.removeEventListener('pointermove', onMove);
      handle.removeEventListener('pointerup', onUp);
    };

    handle.addEventListener('pointermove', onMove);
    handle.addEventListener('pointerup', onUp);
  };

  /** @param {KeyboardEvent} event - A key on the edge */
  const onKeyDown = event => {
    const edge = /** @type {HTMLElement} */ (event.currentTarget);
    const step =
      getComputedStyle(edge).direction === 'rtl' ? -RESIZE_STEP : RESIZE_STEP;
    const next = {
      ArrowLeft: width - step,
      ArrowRight: width + step,
      Home: MIN_WIDTH,
      End: max,
    }[event.key];

    if (next !== undefined) {
      event.preventDefault();
      onResize(clampWidth(next, usableWidth()));
    }
  };

  return html`<div
    class="chat-resize"
    role="separator"
    tabindex="0"
    aria-label="Resize the chat"
    aria-orientation="vertical"
    aria-valuemin=${MIN_WIDTH}
    aria-valuemax=${max}
    aria-valuenow=${width}
    onPointerDown=${onPointerDown}
    onKeyDown=${onKeyDown}
  ></div>`;
};

/**
 * @typedef {object} ChatPanelProps
 * @property {boolean} [history] - Fetch earlier messages in the live dock
 * @property {ChatMessage[]} messages - The thread
 * @property {ChatWait | null} [waiting] - The answer still owed
 * @property {boolean} [loading] - Whether it loads for the first time
 * @property {Error | null} [error] - Why it could not be loaded
 * @property {boolean} [offline] - Whether the live stream is down
 * @property {ChatCommand[]} [commands] - The commands for suggestions
 * @property {(text: string, uploads: string[]) => Promise<void>} onSend -
 * Sends a message
 * @property {() => void} onClose - Closes the panel
 * @property {() => void} [onRetry] - Loads the thread again
 * @property {(id: string) => string} [uploadSrc] - Where uploads are served
 * @property {{ current: HTMLTextAreaElement | null }} [inputRef] - The text
 * box, for focus
 * @property {Partial<Parameters<typeof Composer>[0]>} [composer] - Extra
 * composer props, for the catalog
 * @property {boolean} [dialog] - Shown in a dialog, which has its own heading
 * and close button
 * @property {boolean} [canAttach] - Whether the person may attach files
 * @property {number} [now] - The current time, for the day separators
 * @property {string} [id] - The panel's id
 */

/**
 * The panel's heading and close button.
 *
 * @param {{ onClose: () => void }} props - What closes the panel
 * @returns {Markup} The header
 */
const ChatHeader = ({ onClose }) =>
  html`<header class="chat-header">
    <h2 id="chat-title">Chat</h2>
    <span class="muted small">with the orchestrator</span>
    <${IconButton}
      label="Close the chat"
      consumeEscape=${false}
      onClick=${onClose}
      icon="close"
    />
  </header>`;

/**
 * What goes on besides the messages: offline, a failed load, loading, or an
 * empty thread.
 *
 * @param
 * {{ loading: boolean, error: Error | null, offline: boolean, empty: boolean, canAttach: boolean, onRetry?: () => void }}
 * props - The thread's state, and whether the person may attach files
 * @returns {Markup} The notices
 */
const ChatState = ({ loading, error, offline, empty, canAttach, onRetry }) => {
  const shown = chatLoadError(error);

  return html`
    ${offline ? html`<p class="chat-offline small" role="status"><${Icon} name="alert" />Offline. New answers show once Vespiary is back.</p>` : null}
    <${ErrorNotice}
      error=${shown}
      retry=${onRetry}
      title="The chat did not load"
    />
    ${loading ? html`<${SkeletonRow} />` : null}
    ${
      !loading && !error && empty
        ? html`<div class="chat-empty">
            <${Empty} title="Ask the orchestrator">
              <p class="muted">
                It answers here. Type / for
                commands${canAttach ? ', or attach files' : ''}.
              </p>
            <//>
          </div>`
        : null
    }
  `;
};

/**
 * Pages back from the earliest loaded message in the live dock.
 * @param {{current:HTMLDivElement|null}} list - Scroll container
 * @param {ChatPanelProps} props - Thread
 * @returns {ReturnType<typeof usePrepend> | null} Top sentinel state
 */
const useHistory = (list, { history, messages }) => {
  const version = conversationVersion.value;
  const [resume, setResume] = useState(/** @type {string|null} */ (''));
  const next =
    history && resume !== null && messages.length
      ? resume || String(messages[0]?.id)
      : null;
  const paging = usePrepend(
    list,
    `chat${version}`,
    next,
    async (id, signal, pages) => {
      const page = await readMore(
        id,
        signal,
        async position => {
          const params = new URLSearchParams({ limit: '50' });
          if (conversationId.peek()) {
            params.set('conversationId', conversationId.peek());
          }
          if (position) {
            params.set('before', position);
          }
          const result = await api.get(`/messaging/web/messages?${params}`, {
            signal,
          });
          const items = /** @type {typeof messages} */ (result.messages);
          const before = items.length === 50 ? String(items[0]?.id) : null;
          return { items, next: before };
        },
        { seen: new Set(messages.map(message => message.id)), budget: pages }
      );
      return {
        count: page.items.length,
        /** Preserves any newer copy already received. */ insert: () => {
          if (version !== conversationVersion.peek()) {
            return;
          }
          setResume(page.next && page.items.length ? '' : page.next);
          chatMessages.value = mergeMessages(page.items, chatMessages.value);
        },
      };
    }
  );
  return history && messages.length ? paging : null;
};

/**
 * The chat's content: the thread, what is going on, and the composer. Files
 * dropped anywhere on it are attached.
 *
 * @param {ChatPanelProps} props - The thread and what acts on it
 * @returns {Markup} The panel's body
 */
export const ChatPanel = props => {
  const messages = props.messages.filter(inConversation);
  const { uploadSrc = uploadUrl, canAttach = true } = props;
  const list = useRef(/** @type {HTMLDivElement | null} */ (null));
  const adder = useRef(/** @type {((files: File[]) => void) | null} */ (null));
  const drop = useDropZone(adder);

  const paging = useHistory(list, { ...props, messages });
  const { waiting = null } = props;
  useStickToBottom(
    list,
    messages.length + (waiting ? 0.25 : 0) + (waiting?.cause ? 0.25 : 0)
  );

  return html`<div
    id=${props.id}
    class=${classes('chat-panel', drop.dragging && 'dragging')}
    ...${drop.on}
  >
    ${props.dialog ? null : html`<${ChatHeader} onClose=${props.onClose} />`}
    <${ConversationControls} visible=${props.history} />
    <${ChatState}
      loading=${props.loading ?? false}
      error=${props.error ?? null}
      offline=${props.offline ?? false}
      empty=${messages.length === 0}
      canAttach=${canAttach}
      onRetry=${props.onRetry}
    />
    <div
      class="chat-log"
      role="log"
      aria-live="off"
      aria-label="Messages"
      ref=${list}
    >
      ${paging ? html`<${PagingFooter} up paging=${paging} />` : null}
      <ol class="chat-list">
        <${ThreadItems}
          messages=${messages}
          uploadSrc=${uploadSrc}
          now=${props.now}
          waiting=${waiting}
        />
      </ol>
    </div>
    <${Announcer} messages=${messages} waiting=${waiting} />
    <${Composer}
      onSend=${props.onSend}
      commands=${props.commands ?? []}
      inputRef=${props.inputRef}
      uploadSrc=${uploadSrc}
      canAttach=${canAttach}
      adderRef=${adder}
      ...${props.composer ?? {}}
    />
  </div>`;
};

/**
 * Reads the saved panel width.
 *
 * @returns {number} The width, or the default
 */
const savedWidth = () => {
  const saved = Number(chatPreference(WIDTH_KEY));

  return clampWidth(saved || DEFAULT_WIDTH, usableWidth());
};

/**
 * Closes the panel.
 *
 * @returns {void}
 */
const closeChat = () => toggleChat(false);

/**
 * Restores the preferred width when the window can fit it again.
 *
 * @returns {{ width: number, resize: (next: number) => void }} Dock sizing
 */
const useDockWidth = () => {
  const [width, setWidth] = useState(savedWidth);
  useLayoutEffect(() => {
    /**
     * Rechecks the viewport limit.
     * @returns {void} No return value.
     */
    const updateWidth = () => setWidth(savedWidth());
    updateWidth();
    window.addEventListener('resize', updateWidth);
    return () => window.removeEventListener('resize', updateWidth);
  }, []);

  /** @param {number} next - The new width */
  const resize = next => {
    setWidth(next);
    saveChatPreference(WIDTH_KEY, String(next));
  };

  return { width, resize };
};

/**
 * The chat beside the page, wired to the thread: open with the chat button
 * or the shortcut, and as a dialog on a narrow screen. Opening it focuses the
 * text box; closing it gives focus back to the chat button.
 *
 * @returns {Markup} The panel, or nothing while it is closed
 */
export const ChatDock = () => {
  const narrow = useNarrow();
  const { width, resize } = useDockWidth();
  const slot = useRef(/** @type {HTMLElement | null} */ (null));
  const input = useRef(/** @type {HTMLTextAreaElement | null} */ (null));
  const open = chatOpen.value;

  const mounted = useDockTransition(open, narrow, slot);
  useOpenFocus(open, input);
  useLayoutEffect(() => {
    if (slot.current) {
      slot.current.style.setProperty('--chat-width', `${width}px`);
    }
  }, [width, open, narrow]);

  if (!open && (inboxOpen.value || narrow || !mounted)) {
    return null;
  }

  const panel = html`<${ChatPanel}
    history
    key=${conversationVersion.value}
    messages=${chatMessages.value}
    waiting=${chatWaiting.value}
    loading=${chatLoading.value}
    error=${chatError.value}
    offline=${connection.value === 'offline'}
    commands=${chatCommands.value ?? []}
    onSend=${sendChat}
    onClose=${closeChat}
    onRetry=${() => void loadChat()}
    inputRef=${input}
    dialog=${narrow}
    canAttach=${chatCanAttach()}
    id=${DOCK_ID}
    composer=${{ draft: chatDraft, files: chatDraftFiles, sending: chatSending }}
  />`;

  return html`<${SideSheet}
    side="left"
    narrow=${narrow}
    open=${open}
    title="Chat"
    onClose=${closeChat}
    slot=${slot}
    labelledBy="chat-title"
  >
    ${panel}
    ${!narrow && html`<${ResizeHandle} width=${width} onResize=${resize} />`}
  <//>`;
};

/**
 * The button that opens and closes the chat, with the unread answers.
 *
 * @param {{ class?: string }} props - Extra classes
 * @returns {Markup} The button
 */
export const ChatButton = ({ class: extra }) => {
  const unread = Object.entries(unreadCounts.value).reduce(
    (sum, [id, n]) => (id === conversationId.value ? sum : sum + n),
    chatUnread.value
  );
  const open = chatOpen.value;
  const count = unread > UNREAD_CAP ? `${UNREAD_CAP}+` : String(unread);
  const label = unread > 0 ? `Chat, ${count} unread` : 'Chat';

  return html`<${IconButton}
    class=${classes('chat-button', extra)}
    label=${label}
    tooltip=${!open && `Chat (${shortcutLabel()})`}
    expanded=${open}
    aria-controls=${open ? DOCK_ID : undefined}
    aria-keyshortcuts=${CHAT_SHORTCUT}
    onClick=${toggleFromOpener}
  >
    <${Icon} name="chat" />
    ${unread > 0 ? html`<span class="count" aria-hidden="true">${count}</span>` : null}
  <//>`;
};
