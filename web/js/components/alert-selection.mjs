import { useBulk } from '../lib/bulk.mjs';
import { plural } from '../lib/format.mjs';
import { bulkQuantity } from './bulk-confirmation.mjs';
import { confirmAction } from './dialog.mjs';

/** @import { Markup } from '../types.d.ts' */
/** @import {AlertGroup} from '../lib/alerts.mjs' */

/** Checkboxes are for owners only, since dismissing is all a selection does.
 * @param {AlertGroup[]} rows - Rows shown
 * @param {(ids:number[])=>Promise<void>} [dismiss] - Closes alerts, for who may
 * @returns {{ active: boolean; bar: Markup; check: (group: AlertGroup) => Markup; clear: () => void }} The check, clear and bar.
 */
export function useDismissal(rows, dismiss) {
  const bulk = useBulk(
    'alerts',
    dismiss ? rows : [],
    g => g.key,
    g => g.title
  );

  /**
   * @param {AlertGroup} group - The row receiving the checkbox
   * @returns {Markup} Markup for the check, or no content when hidden.
   */
  const check = group =>
    dismiss && !group.resolved ? bulk.check(group) : null;
  if (!dismiss) {
    return { active: false, bar: null, check, clear: bulk.clear };
  }

  /** Close every occurrence shown in the selected groups, including legacy
   * repeats that have no server deduplication key. */
  const run = async () => {
    const confirmed = await confirmAction({
      title: `Dismiss ${plural(bulk.selected.length, 'alert')} for everyone?`,
      bulk: {
        description:
          'These alerts move to History for everyone until they recur.',
        items: bulk.selected.map(group => ({
          title: group.title,
          detail: plural(group.events.length, 'occurrence'),
        })),
      },
      confirmLabel: `Dismiss ${bulkQuantity(bulk.selected.length, 'alert')}`,
      danger: true,
    });
    if (!confirmed) {
      return;
    }
    await dismiss(bulk.selected.flatMap(group => group.events.map(e => e.id)));
    bulk.clear();
  };
  const bar = bulk.bar([{ label: 'Dismiss for everyone', icon: 'check', run }]);
  return { active: bulk.active, bar, check, clear: bulk.clear };
}
