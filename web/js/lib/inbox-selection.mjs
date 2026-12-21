import { useBulk } from './bulk.mjs';
import { toast } from './toast.mjs';
/** @param {any[]} filtered - Visible notices
 * @param {(action:string,key:string[],read:boolean)=>unknown} change - Personal state writer
 * @param {(row:any)=>string} noticeTitle - Display label */
export function useInboxSelection(filtered, change, noticeTitle) {
  const bulk = useBulk(
    'notifications',
    filtered.filter(r => !r.leaving),
    r => r.key,
    r => noticeTitle(r)
  );
  const unread = bulk.selected.filter(r => !r.review && !r.read);
  return {
    check: bulk.check,
    bar: bulk.bar([
      {
        label: 'Mark read',
        icon: 'check',
        count: unread.length,
        reason: readReason(unread.length),
        /** Mark eligible notifications as read. */
        run: async () => {
          const keys = unread.map(r => r.key);
          await change('readSelected', keys, true);
          toast(
            `Marked ${keys.length} notifications as read.`,
            'ok',
            async () => {
              await change('readSelected', keys, false);
            }
          );
          bulk.clear();
        },
      },
    ]),
  };
}

/** @param {number} count - Eligible notifications */
function readReason(count) {
  if (count > 1000) {
    return 'Select up to 1,000 unread notifications.';
  }
  return count ? null : 'Select unread notifications without pending reviews.';
}
