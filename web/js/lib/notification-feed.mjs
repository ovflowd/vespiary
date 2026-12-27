import { useEffect, useRef, useState } from 'preact/hooks';

import { useOlderPages } from '../components/paging.mjs';
import { api } from './api.mjs';
import { runBatch } from './bulk.mjs';
import { inboxOpen as open } from './chat/state.mjs';
import { subscribe } from './live.mjs';
import { toastError } from './toast.mjs';
import { useResource } from './use-resource.mjs';

/** @import { Pages } from './bulk.mjs' */
/** @import {Dispatch, StateUpdater} from 'preact/hooks' */
/** @import {Entry} from '../components/notifications.mjs' */
/** @typedef {{action:string,key?:string,revision?:number}} Decision */

/**
 * Replay unconfirmed decisions over the latest page. A failed write removes
 * only its own decision, preserving other clicks and incoming stream updates.
 * @param {any} data - Global totals
 * @param {Entry[]} rows - Loaded groups
 * @param {Decision[]} pending - Ordered decisions
 * @param {string} filters - Server view
 * @returns {{ data: any; items: Entry[] }} The visible notices and totals after applying pending inbox actions.
 */
export const optimisticFeed = (data, rows, pending, filters) => {
  if (!data || !pending.length) {
    return { data, items: rows };
  }
  let { count, critical, unread } = data;
  let items = rows;
  for (const { action, key } of pending) {
    const all = action === 'readAll';
    const read = action !== 'unread';
    if (all) {
      count = critical = unread = 0;
    }
    items = items.map(row => {
      if ((!all && row.key !== key) || row.read === read) {
        return row;
      }
      if (!all) {
        const delta = read ? -1 : 1;
        unread += delta;
        if (row.actionable) {
          count += delta;
          if (row.severity === 'critical') {
            critical += delta;
          }
        }
      }
      return { ...row, read };
    });
    if (action === 'dismiss') {
      items = items.filter(row => row.key !== key);
    }
  }
  if (filters.includes('&actions=1') || filters.includes('&unread=1')) {
    items = items.filter(row => !row.read);
  }
  return {
    data: { ...data, count, critical, unread, activityUnread: unread > count },
    items,
  };
};

/** Reads the personal feed and totals.
 * @param {string} query - Applied filters
 * @param {string} cursor - Start offset
 * @param {AbortSignal} signal - Request lifetime
 * @returns {Promise<{items: (Entry & {id: string})[], next: string | null, count: number, critical: number, unread: number, latestAt: number, activityUnread: boolean}>} The inbox response with row keys exposed as IDs and an exhausted cursor normalized to null.
 */
const read = async (query, cursor, signal) => {
  const data = await api.get(
    `/notifications?limit=${open.peek() ? 30 : 1}&cursor=${cursor || 0}${query}`,
    { signal }
  );
  return {
    ...data,
    items: (data.items ?? []).map((/** @type {Entry} */ row) => ({
      ...row,
      id: row.key,
    })),
    next: !data.next ? null : String(data.next),
  };
};

const feedOptions = {
  events: [
    'approval.*',
    'ci.updated',
    'job.*',
    'request.*',
    'alert',
    'alert.changed',
    'webchat.message',
    'people.*',
    'integration.terms',
    'node.*',
    'orchestrator.state',
    'settings.changed',
    'git.updated',
    'source.updated',
    'runner.updated',
  ],
  debounceMs: 1000,
  intervalMs: 60000,
};

/** Feed data and paging controls.
 * @param {string} filters - Query parameters
 * @returns {{ pages:Pages<Entry>, error: Error | null; reload: () => Promise<void>; paging: { busy: boolean; failed: boolean; reload: boolean; message: string; next: string | null; load: (manual?: boolean) => Promise<void>; paused: boolean; empty: number; paged: boolean } & { count: number }; change: (action: string, key?: string | string[], desired?: boolean) => Promise<void>; data: any; items: Entry[] }} Visible notices, pagination state, and the command for updating a notice.
 */
export const useFeed = filters => {
  const visible = open.value;
  const committed = useRef(0);
  const [pending, setPending] = useState(/** @type {Decision[]} */ ([]));
  const {
    data: response,
    error,
    reload,
  } = useResource(
    async signal => {
      const revision = committed.current;
      const snapshot = await read(filters, '', signal);
      if (!signal.aborted && revision) {
        setPending(current =>
          current.filter(item => !item.revision || item.revision > revision)
        );
      }
      return { snapshot, visible, filters };
    },
    [visible, filters],
    feedOptions
  );
  const data =
    response?.visible === visible && response.filters === filters
      ? response.snapshot
      : undefined;
  useReadEvents(reload);
  const { items, paging } = useOlderPages(
    data ?? filters,
    data,
    (cursor, signal) => read(filters, cursor, signal)
  );
  const change = useWriter(committed, setPending, reload);
  const view = optimisticFeed(data, items, pending, filters);
  return {
    ...view,
    pages: noticePages(view.items, filters, data, paging.next),
    error,
    reload,
    paging,
    change,
  };
};

/** @param {Entry[]} items - Loaded notices
 * @param {string} filters - Server view
 * @param {object|undefined} snapshot - Base response
 * @param {string|null} next - Older page
 * @returns {Pages<Entry>} Selectable notices only */
function noticePages(items, filters, snapshot, next) {
  return {
    items: items.filter(row => !row.review),
    key: filters,
    snapshot,
    next,
    /** @param {string} cursor - Older page
     * @param {AbortSignal} signal - Cancel on navigation
     * @returns {Promise<{items:Entry[],next:string|null}>} Older notices */
    async read(cursor, signal) {
      const page = await read(filters, cursor, signal);
      return { items: page.items.filter(row => !row.review), next: page.next };
    },
  };
}

/** @param {()=>Promise<void>} reload - Refresh the feed */
function useReadEvents(reload) {
  useEffect(() => {
    const stop = subscribe('notification.read', () => void reload());
    return () => {
      stop();
    };
  }, [reload]);
}

/** Retire each optimistic change only with a snapshot that started after
 * its write succeeded, even if a live refresh interrupts the final reload.
 * @param {string} action - Personal change
 * @param {(Decision & {revision:number})[]} decisions - Ordered changes
 * @param {{current:number}} committed - Latest confirmed write
 * @param {boolean} [desired] - Selected read state */
async function postChanges(action, decisions, committed, desired) {
  if (action === 'readSelected') {
    const keys = decisions.map(item => item.key);
    await api.post('/notifications', { action, keys, read: desired });
    return;
  }
  await runBatch(decisions, async ({ key, revision }) => {
    await api.post(
      '/notifications',
      action === 'mute' || action === 'unmute'
        ? { action, kind: key }
        : { action, key }
    );
    committed.current = revision;
  });
}

/** @param {{current:number}} committed - Latest confirmed write
 * @param {Dispatch<StateUpdater<Decision[]>>} setPending - Pending decisions
 * @param {()=>Promise<void>} reload - Refresh after writing
 * @returns {(action:string,key?:string|string[],desired?:boolean)=>Promise<void>} Serialized notification writer */
function useWriter(committed, setPending, reload) {
  const queue = useRef(/** @type {Promise<unknown>} */ (Promise.resolve()));
  const sequence = useRef(0);
  /** @param {string} action - Personal change
   * @param {string|string[]} [key] - Notice, selection or kind
   * @param {boolean} [desired] - Desired read state
   * @returns {Promise<void>} Resolves when the queued inbox update finishes.
   */
  const change = (action, key, desired) => {
    const selection = Array.isArray(key);
    const decisions = (selection ? key : [key]).map(id => {
      sequence.current += 1;
      return { action, key: id, revision: sequence.current };
    });
    if (['read', 'unread', 'readAll', 'dismiss'].includes(action)) {
      setPending(current => [...current, ...decisions]);
    }
    const previous = queue.current;
    /** Preserve click order and refresh even after a partial bulk write. */
    const write = async () => {
      await previous;
      try {
        await postChanges(action, decisions, committed, desired);
      } catch (err) {
        /** @type {Set<Decision>} */
        const failed = new Set(
          decisions.filter(d => d.revision > committed.current)
        );
        setPending(current => current.filter(item => !failed.has(item)));
        if (selection) {
          throw err;
        }
        toastError(err);
      } finally {
        await reload();
      }
    };
    const result = write();
    queue.current = Promise.allSettled([result]);
    return result;
  };
  return change;
}
