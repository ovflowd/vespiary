import { useEffect, useRef, useState } from 'preact/hooks';

import { useOlderPages } from '../components/paging.mjs';
import { api } from './api.mjs';
import { inboxOpen as open } from './chat.mjs';
import { useResource } from './hooks.mjs';
import { subscribe } from './live.mjs';
import { toastError } from './toast.mjs';

/** @import {Entry} from '../components/notifications.mjs' */
/** @typedef {{action:string,key?:string,revision?:number}} Decision */

/**
 * Replay unconfirmed decisions over the latest page. A failed write removes
 * only its own decision, preserving other clicks and incoming stream updates.
 * @param {any} data - Global totals
 * @param {Entry[]} rows - Loaded groups
 * @param {Decision[]} pending - Ordered decisions
 * @param {string} filters - Server view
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
  }
  if (filters.includes('&actions=1') || filters.includes('&unread=1')) {
    items = items.filter(row => !row.read);
  }
  return {
    data: { ...data, count, critical, unread, activityUnread: unread > count },
    items,
  };
};

/** @param {string} query - Applied filters
 * @param {string} cursor - Start offset
 * @param {AbortSignal} signal - Request lifetime
 * @returns Personal feed and totals */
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

/** @param {string} filters - Query parameters
 * @returns Data and paging controls */
export const useFeed = filters => {
  const visible = open.value;
  const queue = useRef(/** @type {Promise<unknown>} */ (Promise.resolve()));
  const sequence = useRef(0);
  const committed = useRef(0);
  const [pending, setPending] = useState(/** @type {Decision[]} */ ([]));
  const { data, error, reload } = useResource(
    async signal => {
      const revision = committed.current;
      const snapshot = await read(filters, '', signal);
      if (!signal.aborted && revision) {
        setPending(current =>
          current.filter(item => !item.revision || item.revision > revision)
        );
      }
      return snapshot;
    },
    [visible, filters],
    feedOptions
  );
  useReadEvents(reload);
  const { items, paging } = useOlderPages(
    data ?? filters,
    data,
    (cursor, signal) => read(filters, cursor, signal)
  );
  /** @param {string} action - Personal change
   * @param {string|string[]} [key] - Notice, selection or kind
   * @param {boolean} [desired] - Desired read state */
  const change = (action, key, desired) => {
    if (Array.isArray(key)) {
      return writeSelection(queue, { action, keys: key, desired }, reload);
    }
    sequence.current += 1;
    const decision = { action, key, revision: sequence.current };
    if (['read', 'unread', 'readAll'].includes(action)) {
      setPending(current => [...current, decision]);
    }
    const previous = queue.current;
    /** Preserve click order even when the network is slow. */
    const write = async () => {
      await previous;
      try {
        await api.post(
          '/notifications',
          action === 'mute' || action === 'unmute'
            ? { action, kind: key }
            : { action, key }
        );
        // An SSE refresh can abort this reload. Retire optimistic changes
        // only with a snapshot that started after the write succeeded.
        committed.current = decision.revision;
        await reload();
      } catch (err) {
        toastError(err);
        setPending(current => current.filter(item => item !== decision));
      }
    };
    queue.current = write();
  };
  const view = optimisticFeed(data, items, pending, filters);
  return { ...view, error, reload, paging, change };
};

/** @param {()=>Promise<void>} reload - Refresh the feed */
function useReadEvents(reload) {
  useEffect(() => {
    const stop = subscribe('notification.read', () => void reload());
    return () => {
      stop();
    };
  }, [reload]);
}

/** @param {{current:Promise<unknown>}} queue - Pending changes
 * @param {{action:string,keys:string[],desired?:boolean}} selection - Bulk operation
 * @param {()=>Promise<void>} reload - Refresh the feed */
function writeSelection(queue, { action, keys, desired }, reload) {
  const previous = queue.current;
  /** Keep later changes running if this selection fails. */
  async function write() {
    await previous;
    if (action === 'readSelected') {
      await api.post('/notifications', { action, keys, read: desired });
      await reload();
      return;
    }
    // Dismiss and snooze accept one key per write. Refresh even on partial success.
    try {
      for (const key of keys) {
        await api.post('/notifications', { action, key });
      }
    } finally {
      await reload();
    }
  }
  const result = write();
  queue.current = Promise.allSettled([result]);
  return result;
}
