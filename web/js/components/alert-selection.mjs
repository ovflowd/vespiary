import { useBulk } from '../lib/bulk.mjs';
import { plural } from '../lib/format.mjs';
import { EVERY_PROJECT, isAdmin, may } from '../lib/rights.mjs';
import { bulkQuantity } from './bulk-confirmation.mjs';
import { confirmAction } from './dialog.mjs';

/** @import { Markup, Right } from '../types.d.ts' */
/** @import {AlertGroup} from '../lib/alerts.mjs' */

/**
 * Waking the orchestrator takes a role that operates every project.
 *
 * @param {Right} right - What an alert's action takes
 * @returns {boolean} Whether the viewer may take it somewhere
 */
export const mayAct = right =>
  may(right, right === 'operate' ? EVERY_PROJECT : undefined);

/**
 * Whether the viewer may dismiss a group, as the server marked its alerts for
 * who is no owner.
 *
 * @param {AlertGroup} group - Repeats of one alert
 * @returns {boolean} True when they may
 */
const mayDismiss = group =>
  isAdmin() || group.events.every(event => event.dismissible);

/** Checkboxes show only where the viewer may dismiss, since that is all a
 * selection does.
 * @param {AlertGroup[]} rows - Rows shown
 * @param {(ids:number[])=>Promise<void>} [dismiss] - Closes alerts, for who may
 * @returns {{ active: boolean; bar: Markup; check: (group: AlertGroup) => Markup; clear: () => void }} The check, clear and bar.
 */
export function useDismissal(rows, dismiss) {
  const bulk = useBulk(
    'alerts',
    dismiss ? rows.filter(mayDismiss) : [],
    g => g.key,
    g => g.title
  );

  /**
   * @param {AlertGroup} group - The row receiving the checkbox
   * @returns {Markup} Markup for the check, or no content when hidden.
   */
  const check = group =>
    dismiss && !group.resolved && mayDismiss(group) ? bulk.check(group) : null;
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
