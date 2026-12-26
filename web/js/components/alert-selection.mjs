import { useBulk } from '../lib/bulk.mjs';
import { plural } from '../lib/format.mjs';
import { html } from '../lib/html.mjs';
import { ActionButton } from './buttons/action-button.mjs';
import { confirmAction } from './dialog.mjs';

/** @import { Markup } from '../types.d.ts' */
/** @import {AlertGroup} from '../lib/alerts.mjs' */

/** Checkboxes are for owners only, since dismissing is all a selection does.
 * @param {AlertGroup[]} rows - Rows shown
 * @param {(ids:number[])=>Promise<void>} [dismiss] - Closes alerts, for who may
 * @returns {{ bar: any; check: (group: AlertGroup) => any; clear: () => void }} The check, clear and bar.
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
    return { bar: null, check, clear: bulk.clear };
  }

  /** Close every occurrence shown in the selected groups, including legacy
   * repeats that have no server deduplication key. */
  const run = async () => {
    const confirmed = await confirmAction({
      title: `Dismiss ${plural(bulk.selected.length, 'alert')} for everyone?`,
      body: 'They move to History. The next repeat shows up as a new alert.',
      confirmLabel: 'Dismiss',
      danger: true,
    });
    if (!confirmed) {
      return;
    }
    await dismiss(bulk.selected.flatMap(group => group.events.map(e => e.id)));
    bulk.clear();
  };
  const bar =
    rows.length > 0 && !bulk.selected.length
      ? html`<${ActionButton} class="small ghost" onClick=${bulk.selectAll}
          >Select all matching<//
        >`
      : bulk.bar([{ label: 'Dismiss for everyone', icon: 'check', run }]);
  return { bar, check, clear: bulk.clear };
}
