import { useRef, useState } from 'preact/hooks';

import { api } from '../../lib/api.mjs';
import { mergeMessages } from '../../lib/chat/messages.mjs';
import {
  chatMessages,
  conversationId,
  conversationVersion,
} from '../../lib/chat/state.mjs';
import { html } from '../../lib/html.mjs';
import { readMore } from '../../lib/paging.mjs';
import { PagingFooter, usePrepend } from '../paging.mjs';
import { Announcer, ThreadItems, useStickToBottom } from './thread.mjs';

/** @import { ChatPanelProps } from './panel.mjs' */
/** @import { Markup } from '../../types.d.ts' */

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
 * The selected conversation. Switching mounts it anew, which keeps the focus
 * on what switched it. What it held already is not announced as new.
 *
 * @param {ChatPanelProps} props - The thread
 * @returns {Markup} The messages
 */
export const ChatLog = props => {
  const list = useRef(/** @type {HTMLDivElement | null} */ (null));
  const { messages, waiting = null } = props;
  const paging = useHistory(list, props);
  useStickToBottom(
    list,
    messages.length + (waiting ? 0.25 : 0) + (waiting?.cause ? 0.25 : 0)
  );

  return html`<div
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
          uploadSrc=${props.uploadSrc}
          now=${props.now}
          waiting=${waiting}
        />
      </ol>
    </div>
    ${!props.loading && html`<${Announcer} messages=${messages} waiting=${waiting} />`}`;
};
