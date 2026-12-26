import { useEffect, useRef, useState } from 'preact/hooks';

import { api } from '../../lib/api.mjs';
import { LIVE_RETRY_MS } from '../../lib/constants.mjs';
import { LIVE_LIST_TOP_PX, scrollToNewest } from '../live-list-scroll.mjs';

/** @import { LiveStream } from '../../types.d.ts' */
/** @import { Dispatch, StateUpdater } from 'preact/hooks' */
/** @import { RefObject } from 'preact' */

export const AUDIT_LIMIT = 50;

/** @typedef {{items:any[],next:string|null}} Page */

/**
 * Slide the first page without losing the boundary to older records.
 * @param {Page} page - Visible head
 * @param {any} entry - Next matching row in ascending order
 * @returns {Page} Updated head
 */
const prepend = (page, entry) => {
  const items = [entry, ...page.items];
  if (items.length <= AUDIT_LIMIT) {
    return { ...page, items };
  }
  items.pop();
  return { items, next: items.at(-1).id };
};

/**
 * Follow the same server-side filters as the snapshot. A stream that comes back
 * sends its last event id. A replacement needs the cursor in its URL again.
 * @param {string} filters - Applied query
 * @param {Page|undefined} snapshot - First successful read
 * @param {(entry:any)=>void} receive - Matching record
 * @returns {boolean} Whether the connection is open
 */
const useAuditStream = (filters, snapshot, receive) => {
  const [open, setOpen] = useState(false);
  const listener = useRef(receive);
  listener.current = receive;
  useEffect(() => {
    if (!snapshot) {
      return undefined;
    }
    let cursor = snapshot.items[0]?.id ?? '';
    /** @type {LiveStream | undefined} */
    let source;
    /** @type {ReturnType<typeof setTimeout>|undefined} */
    let timer;

    /** Release the connection even when cached for Back. */
    const stop = () => {
      clearTimeout(timer);
      source?.close();
      source = undefined;
      setOpen(false);
    };

    /** Reopen from the last accepted row, including buffered rows. */
    const start = () => {
      if (source) {
        return;
      }
      const params = new URLSearchParams(filters);
      if (cursor) {
        params.set('after', cursor);
      }
      const stream = api.stream(`/audit/stream?${params}`);
      source = stream;
      stream.addEventListener('open', () => setOpen(true));
      stream.addEventListener('error', () => {
        setOpen(false);
        if (stream.readyState === EventSource.CLOSED && source === stream) {
          stop();
          timer = setTimeout(start, LIVE_RETRY_MS);
        }
      });
      stream.addEventListener('audit', event => {
        const entry = JSON.parse(/** @type {MessageEvent} */ (event).data);
        if (source === stream && entry.id !== cursor) {
          cursor = entry.id;
          listener.current(entry);
        }
      });
    };
    start();
    window.addEventListener('pagehide', stop);
    window.addEventListener('pageshow', start);
    return () => {
      window.removeEventListener('pagehide', stop);
      window.removeEventListener('pageshow', start);
      stop();
    };
  }, [filters, snapshot]);
  return open;
};

/**
 * Keep at most a page of waiting rows, even during a long pause. Returns the
 * head and live controls.
 * @param {string} filters - Applied query
 * @param {Page|undefined} snapshot - Initial read
 * @returns {{
 * head: Page | undefined;
 * paused: boolean;
 * setPaused: Dispatch<StateUpdater<boolean>>;
 * count: number;
 * open: boolean;
 * older: RefObject<boolean>;
 * reveal: () => void
 * }} The visible audit page, pending count, and pause controls
 */
export const useAuditLive = (filters, snapshot) => {
  const [head, setHead] = useState(/** @type {Page|undefined} */ (undefined));
  const [paused, setPaused] = useState(false);
  const [count, setCount] = useState(0);
  const waiting = useRef(/** @type {any[]} */ ([]));
  const older = useRef(false);
  const open = useAuditStream(filters, snapshot, entry => {
    if (!snapshot) {
      return;
    }
    if (
      paused ||
      older.current ||
      window.scrollY > LIVE_LIST_TOP_PX ||
      waiting.current.length
    ) {
      waiting.current.push(entry);
      if (waiting.current.length > AUDIT_LIMIT) {
        waiting.current.shift();
      }
      setCount(n => n + 1);
    } else {
      setHead(current => prepend(current ?? snapshot, entry));
    }
  });

  /** Reveal the buffered page without another request. */
  const reveal = () => {
    if (!snapshot) {
      return;
    }
    const pending = waiting.current;
    const page = pending.reduce(prepend, head ?? snapshot);
    if (count > AUDIT_LIMIT) {
      page.next = page.items.at(-1).id;
    }
    setHead(page);
    waiting.current = [];
    setCount(0);
    setPaused(false);
    scrollToNewest();
  };
  return {
    head: head ?? snapshot,
    paused,
    setPaused,
    count,
    open,
    older,
    reveal,
  };
};
