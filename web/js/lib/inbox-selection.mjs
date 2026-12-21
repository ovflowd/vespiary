import { useLayoutEffect, useState } from 'preact/hooks';

import { IconButton } from '../components/buttons.mjs';
import { exportAction, useBulk } from './bulk.mjs';
import { html } from './html.mjs';
import { toast, toastError } from './toast.mjs';

/** @param {import('../components/notifications.mjs').Entry[]} filtered - Visible notices
 * @param {import('../components/notifications.mjs').Change} change - Personal state writer
 * @param {(row:import('../components/notifications.mjs').Entry)=>string} noticeTitle - Display label
 * @param {boolean} selecting - Show selection controls */
export function useInboxSelection(filtered, change, noticeTitle, selecting) {
  const rows = filtered.filter(row => !row.review);
  const bulk = useBulk('notifications', rows, row => row.key, noticeTitle);
  const [busy, lock] = useState(false);
  useLayoutEffect(() => {
    if (!selecting) {
      bulk.clear();
    }
  }, [selecting]);
  const count = bulk.selected.length;
  const unread = bulk.selected.filter(row => !row.read);
  const download = exportAction(
    'notifications',
    bulk.selected.map(row => ({ id: row.key, title: noticeTitle(row) }))
  );

  /** @param {string} action - Apply to the selected rows */
  async function run(action) {
    lock(true);
    try {
      if (action === 'readSelected') {
        const keys = unread.map(row => row.key);
        await change(action, keys, true);
        toast(
          `Marked ${keys.length} notifications as read.`,
          'ok',
          async () => {
            await change(action, keys, false);
          }
        );
      } else {
        await change(
          action,
          bulk.selected.map(row => row.key)
        );
      }
      bulk.clear();
    } catch (error) {
      toastError(error);
    } finally {
      lock(false);
    }
  }

  return {
    /** @param {import('../components/notifications.mjs').Entry} row - Visible notice */
    check: row => selecting && !row.review && bulk.check(row),
    bar:
      selecting &&
      selectionBar({
        busy,
        count,
        total: rows.length,
        unread: unread.length,
        run,
        download,
        clear: bulk.clear,
        selectAll: bulk.selectAll,
      }),
  };
}

/** @param {{busy:boolean,count:number,total:number,unread:number,run:(action:string)=>Promise<void>,download:ReturnType<typeof exportAction>,clear:()=>void,selectAll:()=>Promise<void>}} options - Selection controls */
function selectionBar(options) {
  const { busy, count, total, unread } = options;
  const { run, download, clear, selectAll } = options;
  return html`<div
    class="inbox-buttons inbox-selection"
    role="group"
    aria-label="Selection"
  >
    <span aria-live="polite">${count} selected</span>
    <button
      class="sm ghost"
      disabled=${busy || count === total}
      onClick=${selectAll}
    >
      Select all
    </button>
    <button
      class="sm"
      disabled=${busy || !unread || unread > 1000}
      onClick=${() => run('readSelected')}
    >
      Mark read
    </button>
    <button
      class="sm"
      disabled=${busy || !count}
      onClick=${() => run('dismiss')}
    >
      Dismiss
    </button>
    <select
      class="button sm"
      aria-label="Snooze"
      disabled=${busy || !count}
      onChange=${(/** @type {Event} */ event) => {
        const menu = /** @type {HTMLSelectElement} */ (event.currentTarget);
        void run(menu.value);
        menu.value = '';
      }}
    >
      <option value="" disabled selected>Snooze</option>
      <option value="1h">1 hour</option>
      <option value="1d">1 day</option>
    </select>
    <${IconButton}
      icon="download"
      label="Export selection"
      disabled=${!count}
      onClick=${download.run}
    />
    <button class="sm ghost" disabled=${busy || !count} onClick=${clear}>
      Clear
    </button>
  </div>`;
}
