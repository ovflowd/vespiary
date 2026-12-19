import { useEffect, useRef, useState } from 'preact/hooks';

import { api } from '../../lib/api.mjs';
import {
  awaitingAnswer,
  chatCanAttach,
  chatCommands,
  chatDraft,
  chatDraftFiles,
  chatError,
  chatLoadError,
  chatLoading,
  chatMessages,
  chatOpen,
  chatSending,
  chatUnread,
  clampWidth,
  coarsePointer,
  DEFAULT_WIDTH,
  loadChat,
  loadCommands,
  markChatRead,
  mergeMessages,
  MIN_WIDTH,
  sendChat,
  shortcutLabel,
  toggleChat,
  WIDTH_KEY,
} from '../../lib/chat.mjs';
import { classes, html } from '../../lib/html.mjs';
import { connection } from '../../lib/live.mjs';
import { Modal } from '../dialog.mjs';
import { Icon } from '../icons.mjs';
import { PagingFooter, usePrepend } from '../paging.mjs';
import { Skeleton } from '../skeleton.mjs';
import { Tooltip } from '../tooltip.mjs';
import { Empty, ErrorNotice } from '../ui.mjs';
import { Composer } from './composer.mjs';
import { uploadUrl } from './message.mjs';
import {
  Announcer,
  ThreadItems,
  useDropZone,
  useStickToBottom,
} from './thread.mjs';

/** @import { ChatCommand, ChatMessage, Markup } from '../../types.d.ts' */

/** How far an arrow key moves the panel's edge, in pixels. */
const RESIZE_STEP = 16;

/** The shortcut that opens and closes the panel, as `aria-keyshortcuts` says it. */
const CHAT_SHORTCUT = 'Control+Shift+Period';

/** The open panel's id, for the chat button's `aria-controls`. */
const DOCK_ID = 'chat-dock';

/** The most unread answers the button counts; more show as 9+. */
const UNREAD_CAP = 9;

/**
 * Whether the panel would be too narrow beside the page, so it opens as a
 * dialog instead.
 *
 * @returns {boolean} True below 720 px
 */
const useNarrow = () => {
  const query = '(max-width: 720px)';
  const [narrow, setNarrow] = useState(
    () => typeof matchMedia === 'function' && matchMedia(query).matches
  );

  useEffect(() => {
    const list = matchMedia(query);
    /** Follows the window's width. */
    const change = () => setNarrow(list.matches);

    list.addEventListener('change', change);

    return () => list.removeEventListener('change', change);
  }, []);

  return narrow;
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
  const max = clampWidth(Number.MAX_SAFE_INTEGER, window.innerWidth);

  /** @param {PointerEvent} move - The pointer moving */
  const onMove = move =>
    onResize(clampWidth(window.innerWidth - move.clientX, window.innerWidth));

  /** @param {PointerEvent} event - The press on the edge */
  const onPointerDown = event => {
    event.preventDefault();
    const handle = /** @type {HTMLElement} */ (event.currentTarget);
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
    const next = {
      ArrowLeft: width + RESIZE_STEP,
      ArrowRight: width - RESIZE_STEP,
      Home: max,
      End: MIN_WIDTH,
    }[event.key];

    if (next !== undefined) {
      event.preventDefault();
      onResize(clampWidth(next, window.innerWidth));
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
    <button
      type="button"
      class="ghost icon small"
      aria-label="Close the chat"
      onClick=${onClose}
    >
      <${Icon} name="close" />
    </button>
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
    ${loading ? html`<${Skeleton} />` : null}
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
 * @returns Top sentinel state
 */
const useHistory = (list, props) => {
  const { messages } = props;
  const [end, setEnd] = useState(false);
  const cursor =
    props.history && !end && messages.length ? String(messages[0]?.id) : null;
  const paging = usePrepend(list, 'chat', cursor, async (before, signal) => {
    const page = await api.get(
      `/messaging/web/messages?before=${before}&limit=50`,
      { signal }
    );
    return {
      count: page.messages.length,
      /** Preserves any newer copy already received. */ insert: () => {
        setEnd(page.messages.length < 50);
        chatMessages.value = mergeMessages(page.messages, chatMessages.value);
      },
    };
  });
  return props.history && messages.length ? paging : null;
};

/**
 * The chat's content: the thread, what is going on, and the composer. Files
 * dropped anywhere on it are attached.
 *
 * @param {ChatPanelProps} props - The thread and what acts on it
 * @returns {Markup} The panel's body
 */
export const ChatPanel = props => {
  const { messages, uploadSrc = uploadUrl, canAttach = true } = props;
  const list = useRef(/** @type {HTMLDivElement | null} */ (null));
  const adder = useRef(/** @type {((files: File[]) => void) | null} */ (null));
  const drop = useDropZone(adder);

  const paging = useHistory(list, props);
  useStickToBottom(list, messages.length + (awaitingAnswer(messages) ? 1 : 0));

  return html`<div
    id=${props.id}
    class=${classes('chat-panel', drop.dragging && 'dragging')}
    ...${drop.on}
  >
    ${props.dialog ? null : html`<${ChatHeader} onClose=${props.onClose} />`}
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
        />
      </ol>
    </div>
    <${Announcer} messages=${messages} />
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
  const saved = Number(localStorage.getItem(WIDTH_KEY));

  return clampWidth(saved || DEFAULT_WIDTH, window.innerWidth);
};

/**
 * Closes the panel.
 *
 * @returns {void}
 */
const closeChat = () => toggleChat(false);

/**
 * Closes the panel on Escape, unless something inside took the key or a
 * dialog opened from it, such as an image, has it.
 *
 * @param {KeyboardEvent} event - A key in the panel
 * @returns {void}
 */
const closeOnEscape = event => {
  const target = /** @type {Element | null} */ (event.target);

  if (
    event.key === 'Escape' &&
    !event.defaultPrevented &&
    !target?.closest?.('dialog')
  ) {
    closeChat();
  }
};

/**
 * While the panel is open: loads the commands, focuses the text box (not on
 * a touch screen, where that opens the keyboard over the thread), marks the
 * thread read when the page shows again, and gives focus back to what opened
 * it on close.
 *
 * @param {boolean} open - Whether the panel is open
 * @param {{ current: HTMLTextAreaElement | null }} input - The text box
 * @returns {void}
 */
const useOpenFocus = (open, input) => {
  useEffect(() => {
    if (!open) {
      return undefined;
    }

    const opener = /** @type {HTMLElement | null} */ (document.activeElement);
    void loadCommands();
    if (!coarsePointer()) {
      requestAnimationFrame(() => input.current?.focus());
    }

    /** Marks the thread read when the page is shown again. */
    const onVisible = () => void markChatRead();

    document.addEventListener('visibilitychange', onVisible);

    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      opener?.focus();
    };
  }, [open]);
};

/**
 * The chat beside the page, wired to the thread: open with the chat button
 * or the shortcut, and as a dialog on a narrow screen. Opening it focuses the
 * text box; closing it gives focus back to what opened it.
 *
 * @returns {Markup} The panel, or nothing while it is closed
 */
export const ChatDock = () => {
  const narrow = useNarrow();
  const [width, setWidth] = useState(savedWidth);
  const input = useRef(/** @type {HTMLTextAreaElement | null} */ (null));
  const open = chatOpen.value;

  useOpenFocus(open, input);
  useEffect(() => {
    document.documentElement.style.setProperty('--chat-width', `${width}px`);
  }, [width]);

  if (!open) {
    return null;
  }

  /** @param {number} next - The new width */
  const resize = next => {
    setWidth(next);
    localStorage.setItem(WIDTH_KEY, String(next));
  };

  const panel = html`<${ChatPanel}
    history
    messages=${chatMessages.value}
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

  if (narrow) {
    return html`<${Modal}
      open=${true}
      title="Chat"
      onClose=${closeChat}
      class="chat-sheet"
      >${panel}<//
    >`;
  }

  return html`<aside
    class="chat-dock"
    aria-labelledby="chat-title"
    onKeyDown=${closeOnEscape}
  >
    <${ResizeHandle} width=${width} onResize=${resize} />
    ${panel}
  </aside>`;
};

/**
 * The button that opens and closes the chat, with the unread answers.
 *
 * @param {{ class?: string }} props - Extra classes
 * @returns {Markup} The button
 */
export const ChatButton = ({ class: extra }) => {
  const unread = chatUnread.value;
  const open = chatOpen.value;
  const count = unread > UNREAD_CAP ? `${UNREAD_CAP}+` : String(unread);
  const label = unread > 0 ? `Chat, ${count} unread` : 'Chat';

  return html`<${Tooltip} content=${`Chat (${shortcutLabel()})`}>
    <button
      type="button"
      class=${classes('ghost icon chat-button', extra)}
      aria-label=${label}
      aria-expanded=${open}
      aria-controls=${open ? DOCK_ID : undefined}
      aria-keyshortcuts=${CHAT_SHORTCUT}
      onClick=${() => toggleChat()}
    >
      <${Icon} name="chat" />
      ${unread > 0 ? html`<span class="count" aria-hidden="true">${count}</span>` : null}
    </button>
  <//>`;
};
