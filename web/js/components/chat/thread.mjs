import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';

import {
  awaitingAnswer,
  dayLabel,
  plainText,
  sameDay,
} from '../../lib/chat.mjs';
import { truncate } from '../../lib/format.mjs';
import { html } from '../../lib/html.mjs';
import { SkeletonText } from '../skeleton.mjs';
import { ChatMessageItem } from './message.mjs';

/** @import { ChatMessage, Markup } from '../../types.d.ts' */

/** How much of an answer the screen reader announces. */
const ANNOUNCED_CHARS = 300;

/**
 * The last finished answer, for the screen reader, without its Markdown. The
 * log is not live, so sent messages, progress lines and reloads are not read
 * out, and the answer only once.
 *
 * @param {{ messages: ChatMessage[] }} props - The thread
 * @returns {Markup} A polite live region
 */
export const Announcer = ({ messages }) => {
  const last = messages.findLast(
    message => message.direction === 'out' && message.kind !== 'progress'
  );
  const seen = useRef(last?.id ?? 0);
  const [text, setText] = useState('');

  useEffect(() => {
    if (last && last.id > seen.current) {
      seen.current = last.id;
      setText(`Vespiary: ${truncate(plainText(last.text), ANNOUNCED_CHARS)}`);
    }
  }, [last?.id]);

  return html`<div class="sr-only" aria-live="polite">${text}</div>`;
};

/**
 * Keeps the newest message in view as the thread grows, unless the person
 * scrolled up to read.
 *
 * @param {{ current: HTMLElement | null }} ref - The scrolling list
 * @param {number} count - How many messages it holds
 * @returns {void}
 */
export const useStickToBottom = (ref, count) => {
  const pinned = useRef(true);

  useLayoutEffect(() => {
    const list = ref.current;
    if (list && pinned.current) {
      list.scrollTop = list.scrollHeight;
    }
  }, [count]);

  useEffect(() => {
    const list = ref.current;
    if (!list) {
      return undefined;
    }

    /** Remembers whether the person is at the bottom. */
    const onScroll = () => {
      pinned.current =
        list.scrollHeight - list.scrollTop - list.clientHeight < 40;
    };

    list.addEventListener('scroll', onScroll);

    return () => list.removeEventListener('scroll', onScroll);
  }, []);
};

/**
 * The thread's items: a day separator where the date changes, each message,
 * and the working line while an answer is owed.
 *
 * @param
 * {{ messages: ChatMessage[], uploadSrc: (id: string) => string, now?: number }}
 * props - The thread, where uploads are served, and the current time
 * @returns {Markup} The list items
 */
export const ThreadItems = ({ messages, uploadSrc, now }) => {
  const lastMine = messages.findLast(message => message.direction === 'in');

  const items = messages.flatMap((message, index) => {
    const previous = messages[index - 1];
    const item = html`<${ChatMessageItem}
      key=${message.id}
      message=${message}
      uploadSrc=${uploadSrc}
      latest=${message === lastMine}
    />`;

    if (previous && sameDay(previous.createdAt, message.createdAt)) {
      return [item];
    }

    return [
      html`<li class="chat-day" key=${`day-${message.id}`}>
        <span>${dayLabel(message.createdAt, now)}</span>
      </li>`,
      item,
    ];
  });

  return html`${items}
  ${
    awaitingAnswer(messages)
      ? html`<li class="chat-working small muted" key="working">
          <${SkeletonText} count=${1} label="Working…" />
        </li>`
      : null
  }`;
};

/**
 * Whether a drag carries files.
 *
 * @param {DragEvent} event - The drag
 * @returns {boolean} True when it does
 */
const carriesFiles = event =>
  [...(event.dataTransfer?.types ?? [])].includes('Files');

/**
 * Lets files dragged over the panel be dropped.
 *
 * @param {DragEvent} event - The drag
 * @returns {void}
 */
const onDragOver = event => {
  if (carriesFiles(event)) {
    event.preventDefault();
  }
};

/**
 * Files dragged over the panel: the outline while they are, and the drop
 * handed to the composer. A drop is always taken, so the browser never
 * leaves the dashboard to open the file. Entering and leaving the panel's
 * children is counted, so the outline does not flicker.
 *
 * @param {{ current: ((files: File[]) => void) | null }} adder - What adds
 * files to the composer, when it takes them
 * @returns {{ dragging: boolean, on: Record<string, (event: DragEvent) => void> }}
 * Whether files are over the panel, and its handlers
 */
export const useDropZone = adder => {
  const depth = useRef(0);
  const [dragging, setDragging] = useState(false);

  /** @param {DragEvent} event - Files entering the panel or a child */
  const onDragEnter = event => {
    if (carriesFiles(event)) {
      depth.current += 1;
      setDragging(Boolean(adder.current));
    }
  };

  /** @param {DragEvent} event - Files leaving the panel or a child */
  const onDragLeave = event => {
    if (carriesFiles(event)) {
      depth.current = Math.max(0, depth.current - 1);
      setDragging(depth.current > 0 && Boolean(adder.current));
    }
  };

  /** @param {DragEvent} event - Files dropped */
  const onDrop = event => {
    event.preventDefault();
    depth.current = 0;
    setDragging(false);
    adder.current?.([...(event.dataTransfer?.files ?? [])]);
  };

  return { dragging, on: { onDragEnter, onDragLeave, onDragOver, onDrop } };
};
