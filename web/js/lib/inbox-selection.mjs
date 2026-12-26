import { useId, useLayoutEffect, useState } from 'preact/hooks';

import { IconButton } from '../components/buttons/icon-button.mjs';
import { useBulk } from './bulk.mjs';
import { html } from './html.mjs';
import { toast, toastError } from './toast.mjs';

/** @import { Markup } from '../types.d.ts' */
/** @import { Change, Entry } from '../components/notifications.mjs' */

/** @param {Entry[]} filtered - Visible notices
 * @param {Change} change - Personal state writer
 * @param {(row:Entry)=>string} noticeTitle - Display label
 * @param {boolean} selecting - Show selection controls
 * @returns {{ check: (row: Entry) => Markup; bar: Markup }} The row checkbox renderer and bulk controls for the inbox.
 */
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
    /**
     * @param {Entry} row - Visible notice
     * @returns {Markup} A row checkbox when selection is enabled and the notice is selectable.
     */
    check: row => selecting && !row.review && bulk.check(row),
    bar:
      selecting &&
      selectionBar({
        busy,
        count,
        total: rows.length,
        unread: unread.length,
        run,
        clear: bulk.clear,
        selectAll: bulk.selectAll,
      }),
  };
}

/** @param {KeyboardEvent & {currentTarget: HTMLDivElement}} event - Key within the toolbar */
function keepSheetOpen(event) {
  if (event.key !== 'Escape') {
    return;
  }
  const menu = event.currentTarget.querySelector('.inbox-snooze:popover-open');
  if (menu instanceof HTMLElement) {
    event.preventDefault();
    event.stopPropagation();
    menu.hidePopover();
    const trigger = event.currentTarget.querySelector(
      ':scope > button[popovertarget]'
    );
    if (trigger instanceof HTMLButtonElement) {
      trigger.focus();
    }
  }
}

/**
 * @param {{busy:boolean,count:number,total:number,unread:number,run:(action:string)=>Promise<void>,clear:()=>void,selectAll:()=>Promise<void>}} options - Selection controls
 * @returns {Markup} Markup for “Selection”.
 */
function selectionBar(options) {
  const { busy, count, total, unread } = options;
  const { run, clear, selectAll } = options;
  return html`<div
    class="inbox-buttons inbox-selection control-row"
    data-size="small"
    onKeyDown=${keepSheetOpen}
    role="group"
    aria-label="Selection"
  >
    <span aria-live="polite">${count} selected</span>
    <${IconButton}
      icon="check"
      label="Select all"
      disabled=${busy || count === total}
      onClick=${selectAll}
    />
    <${IconButton}
      icon="eye"
      label="Mark read"
      disabled=${busy || !unread || unread > 1000}
      onClick=${() => run('readSelected')}
    />
    <${IconButton}
      icon="archive"
      label="Dismiss"
      disabled=${busy || !count}
      onClick=${() => run('dismiss')}
    />
    <${SnoozeControl} disabled=${busy || !count} run=${run} />
    <${IconButton}
      icon="close"
      label="Clear"
      disabled=${busy || !count}
      onClick=${clear}
    />
  </div>`;
}

/**
 * @param {{disabled:boolean,run:(action:string)=>Promise<void>}} props - Snooze durations for the selection
 * @returns {Markup} Markup for “Snooze”.
 */
function SnoozeControl({ disabled, run }) {
  const snoozeId = useId();
  return html`
    <${IconButton}
      icon="clock"
      label="Snooze"
      disabled=${disabled}
      popovertarget=${snoozeId}
      consumeEscape=${false}
    />
    <div
      id=${snoozeId}
      class="inbox-snooze"
      popover="auto"
      role="group"
      aria-label="Snooze duration"
    >
      <button
        type="button"
        class="ghost"
        popovertarget=${snoozeId}
        popovertargetaction="hide"
        onClick=${() => run('1h')}
      >
        1 hour
      </button>
      <button
        type="button"
        class="ghost"
        popovertarget=${snoozeId}
        popovertargetaction="hide"
        onClick=${() => run('1d')}
      >
        1 day
      </button>
    </div>
  `;
}
