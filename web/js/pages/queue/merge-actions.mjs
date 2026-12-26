import { BulkActionBar } from '../../components/bulk-action-bar.mjs';
import { Icon } from '../../components/icons.mjs';
import { ActionsCell, RowAction } from '../../components/row-actions.mjs';
import { Toggletip, Tooltip } from '../../components/tooltip.mjs';
import { html } from '../../lib/html.mjs';
import { beingFixed } from '../../lib/merge-reasons.mjs';
import { href, jobPath } from '../../lib/router.mjs';
import { toast } from '../../lib/toast.mjs';
import { mergeEntryName } from './merge-entry-name.mjs';

/** @import { Selection } from './selection.mjs' */
/** @import { RowProps, TableProps } from './types.d.ts' */

/** @param {{state:string}} entry - Landing outcome */
export function needsReconciliation(entry) {
  return ['unknown: verify', 'needs verification'].includes(entry.state);
}

/** @param {any} e - Queue entry */
export const removable = e =>
  !needsReconciliation(e) &&
  e.category !== 'Retired' &&
  !['landing', 'landed', 'landed-equivalent'].includes(e.state);

/** @param {string} url - Destination
 * @param {string} icon - Action icon
 * @param {string} label - Accessible name */
export function iconLink(url, icon, label) {
  return html`<${Tooltip} content=${label}
    ><a class="button icon small ghost" aria-label=${label} href=${url}
      ><${Icon} name=${icon} /></a
  ><//>`;
}

/** @param {string} id - Job
 * @param {string} icon - Menu icon
 * @param {string} label - Menu text */
const jobLink = (id, icon, label) =>
  html`<a class="button small" href=${href(jobPath(id))}
    ><${Icon} name=${icon} />${label}</a
  >`;

/** The row's own buttons say whose they are. The menu does so in its name.
 * @param {RowProps} props - Entry and lane commands
 * @param {boolean} [labelled] - Show the text, for a menu */
const commander =
  ({ e, run }, labelled) =>
  (
    /** @type {string} */ action,
    /** @type {string} */ icon,
    /** @type {string} */ label,
    /** @type {object} */ extra = {}
  ) =>
    html`<${RowAction}
      labelled=${labelled}
      label=${labelled ? label : `${label} ${mergeEntryName(e)}`}
      title=${label}
      icon=${icon}
      danger=${action === 'remove'}
      onClick=${() => run(action, [e], extra)}
    />`;

/** @param {RowProps} props - Waiting entry and its place among all of them */
function orderItems(props) {
  const { e, index, count } = props;
  const item = commander(props, true);
  return html`${index > 0 && item('up', 'up', 'Move up')}
  ${index < count - 1 && item('down', 'down', 'Move down')}
  ${e.priority < 1000 && item('priority', 'plus', 'Raise priority', { priority: e.priority + 1 })}
  ${e.priority > -1000 && item('priority', 'minus', 'Lower priority', { priority: e.priority - 1 })}`;
}

/** Trying again helps only if something changed since the last failure.
 * @param {RowProps} props - Failed entry and lane commands */
function failedStep(props) {
  const { e } = props;
  if (beingFixed(e)) {
    return null;
  }
  if (!e.unchanged) {
    return commander(props)('retry', 'rerun', 'Retry');
  }
  return !e.fix && commander(props)('fix', 'wrench', 'Queue fix');
}

/** @param {RowProps} props - Failed entry and lane commands */
function fixItem(props) {
  const { e } = props;
  return (
    !e.fix &&
    !e.unchanged &&
    commander(props, true)('fix', 'wrench', 'Queue fix')
  );
}

/** @param {RowProps} props - Entry that somebody turned down */
function withdrawItem(props) {
  const { e } = props;
  return (
    e.state === 'needs decision' &&
    e.turnedDown &&
    commander(props, true)('withdraw-rejection', 'rerun', 'Withdraw rejection')
  );
}

/** The next step stays visible. Everything else sits in the menu.
 * @param {RowProps} props - Entry and lane commands */
export function rowActions(props) {
  const { e, index } = props;
  const button = commander(props);
  const failed = e.state === 'failed';
  return html`<${ActionsCell}>
    ${failed && failedStep(props)}
    ${needsReconciliation(e) && button('reconcile', 'refresh', 'Check remote history', { candidate: e.candidate })}
    ${e.state === 'needs decision' && !e.landingDenied && button('approve', 'check', 'Approve Land', { candidate: e.candidate, expected: e.base })}
    ${removable(e) && button('remove', 'trash', 'Remove')}
    <${Toggletip}
      label=${`Actions for ${mergeEntryName(e)}`}
      icon=${html`<${Icon} name="more" />`}
      class="merge-menu"
      closeOnSelect
      alignEnd
    >
      ${index >= 0 && orderItems(props)} ${failed && fixItem(props)}
      ${withdrawItem(props)} ${jobLink(e.review, 'search', 'View review')}
      ${e.integration && jobLink(e.integration, 'logs', 'Integration log')}
      ${e.checks?.map((/** @type {string} */ id, /** @type {number} */ i) => jobLink(id, 'terminal', i === e.checks.length - 1 ? 'Candidate log' : 'Baseline log'))}
      ${e.gate?.job && jobLink(e.gate.job, 'wrench', 'Check repair')}
      ${e.gate?.review && jobLink(e.gate.review, 'search', 'Repair review')}
    <//>
  <//>`;
}

/** @param {any[]} selected - Editable entries on any page
 * @param {Pick<TableProps,'run'|'lane'>} props - Lane commands
 * @param {any[]} eligible - Removable entries of the tab
 * @param {Selection} selection - Lane selection
 */
export function bulkActions(selected, { run, lane }, eligible, selection) {
  const raise = selected.filter(
    e => e.state === 'waiting' && e.priority < 1000
  );
  /** Clears this lane. */
  const clear = () => selection.pickAll([...selection.ids], false);
  /** Raises only waiting entries below the maximum. */
  async function increase() {
    await run('raiseSelected', raise);
    clear();
    toast('Priority raised.', 'ok', async () => {
      await run('restorePriority', raise);
    });
  }
  return html`<${BulkActionBar}
    count=${selected.length}
    total=${eligible.length}
    clear=${clear}
    selectAll=${() =>
      selection.pickAll(
        eligible.map(e => e.id),
        true
      )}
    actions=${[{ icon: 'top', label: 'Raise priority', count: raise.length, reason: raise.length ? null : 'Select waiting entries below maximum priority.', run: increase }]}
    remove=${{
      description: `Remove entries from the merge queue for ${lane.name} → ${lane.base}. Jobs and branches are kept.`,
      /** @param {boolean} all - Entire lane */
      run: async all => {
        await run('removeConfirmed', all ? eligible : selected);
        clear();
      },
    }}
  />`;
}
