import { useBulk } from './bulk.mjs';
import { toast } from './toast.mjs';

/** @import { BulkAction } from '../components/bulk-action-bar.mjs' */
/** @import { Pages } from './bulk.mjs' */
/** @import { Change, Entry } from '../components/notifications.mjs' */
/** @import { Markup } from '../types.d.ts' */
/** @param {Entry[]|Pages<Entry>} source - Eligible notices
 * @param {Change} change - Personal state writer
 * @param {(row:Entry)=>string} noticeTitle - Display label
 * @returns {{active:boolean,check:(row:Entry)=>Markup,bar:Markup}} Inbox selection controls */
export function useInboxSelection(source, change, noticeTitle) {
  const bulk = useBulk('notifications', source, row => row.key, noticeTitle);
  /** @param {string} label - Name
   * @param {string} icon - Icon
   * @param {string} action - Personal command
   * @param {boolean} [read] - Desired read state
   * @returns {BulkAction} Action for eligible notices */
  function command(label, icon, action, read) {
    const keys = bulk.selected
      .filter(row => read === undefined || row.read !== read)
      .map(row => row.key);
    return {
      label,
      icon,
      count: keys.length,
      reason:
        (!keys.length ? 'No matching notifications selected.' : null) ??
        (read !== undefined && keys.length > 1000
          ? 'Select up to 1,000 notifications.'
          : null),
      /** Undo only the notices that changed. */
      async run() {
        try {
          await change(action, keys, read);
          if (read !== undefined) {
            toast(
              `Marked ${keys.length} notifications as ${read ? 'read' : 'unread'}.`,
              'ok',
              async () => {
                await change(action, keys, !read);
              }
            );
          }
        } finally {
          bulk.clear();
        }
      },
    };
  }
  return {
    active: bulk.active,
    /** @param {Entry} row - Visible notice
     * @returns {Markup} Eligible checkbox */
    check: row => !row.review && bulk.check(row),
    bar: bulk.bar(
      [
        command('Mark read', 'eye', 'readSelected', true),
        command('Mark unread', 'bell', 'readSelected', false),
        command('Dismiss', 'archive', 'dismiss'),
        command('Snooze 1 hour', 'clock', '1h'),
        command('Snooze 1 day', 'clock', '1d'),
      ],
      undefined,
      false
    ),
  };
}
