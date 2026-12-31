import { BulkActionBar } from '../../components/bulk-action-bar.mjs';
import { Icon } from '../../components/icons.mjs';
import { ActionsCell, RowAction } from '../../components/row-actions.mjs';
import { Toggletip, Tooltip } from '../../components/tooltip.mjs';
import { html } from '../../lib/html.mjs';
import { beingFixed, isReviewRefusal } from '../../lib/merge-reasons.mjs';
import { may } from '../../lib/rights.mjs';
import { href, jobPath } from '../../lib/router.mjs';
import { toast } from '../../lib/toast.mjs';
import { mergeEntryName } from './merge-entry-name.mjs';

/** @import { Markup } from '../../types.d.ts' */

/** @import { BulkAction } from '../../components/bulk-action-bar.mjs' */
/** @import { Selection } from './selection.mjs' */
/** @import { RowProps, TableProps } from './types.d.ts' */

/**
 * @param {{state:string}} entry - Landing outcome
 * @returns {boolean} Whether the remote outcome needs to be verified
 */
export function needsReconciliation(entry) {
  return ['unknown: verify', 'needs verification'].includes(entry.state);
}

/**
 * @param {any} e - Queue entry
 * @returns {boolean} Whether this entry can be removed from its lane
 */
export const removable = e =>
  !needsReconciliation(e) &&
  e.category !== 'Retired' &&
  !['landing', 'landed', 'landed-equivalent'].includes(e.state);

/**
 * Besides adding, ordering and removing, which whoever sees a lane may do.
 *
 * @param {any} lane - Queue of one branch
 * @returns {{runs:boolean, manages:boolean}} Whether the viewer may keep it
 * running, and whether they manage it
 */
export const laneRights = ({ project, name }) => {
  const where = { id: project, name };
  return {
    runs: may(['operate', 'manage'], where),
    manages: may('manage', where),
  };
};

/** @param {string} url - Destination
 * @param {string} icon - Action icon
 * @param {string} label - Accessible name
 * @returns {Markup} An accessible icon link with a tooltip
 */
export function iconLink(url, icon, label) {
  return html`<${Tooltip} content=${label}
    ><a class="button icon small ghost" aria-label=${label} href=${url}
      ><${Icon} name=${icon} /></a
  ><//>`;
}

/** @param {string} id - Job
 * @param {string} icon - Menu icon
 * @param {string} label - Menu text
 * @returns {Markup} A link to the job with its icon and label
 */
const jobLink = (id, icon, label) =>
  html`<a class="button small" href=${href(jobPath(id))}
    ><${Icon} name=${icon} />${label}</a
  >`;

/** The row's own buttons say whose they are. The menu does so in its name.
 * @param {RowProps} props - Entry and lane commands
 * @param {boolean} [labelled] - Show the text, for a menu
 * @returns {(action: string, icon: string, label: string, extra?: object) => Markup}
 * A factory for buttons that run entry commands
 */
const commander =
  ({ e, run }, labelled) =>
  (
    /** @type {string} */ action,
    /** @type {string} */ icon,
    /** @type {string} */ label,
    /** @type {object} */ extra = {}
  ) => {
    const primary = action === 'approve';
    return html`<${RowAction}
      labelled=${labelled || primary || (action === 'fix' && isReviewRefusal(e.reason))}
      primary=${primary}
      opensDialog=${primary}
      label=${labelled ? label : `${label} ${mergeEntryName(e)}`}
      title=${primary ? 'Approve landing this change' : label}
      text=${label}
      icon=${icon}
      danger=${action === 'remove'}
      onClick=${() => run(action, [e], extra)}
    />`;
  };

/**
 * @param {RowProps} props - Waiting entry and its place among all of them
 * @returns {Markup} The reorder and priority controls allowed for the entry
 */
function orderItems(props) {
  const { e, index, count } = props;
  const item = commander(props, true);
  return html`${index > 0 && item('up', 'up', 'Move up')}
  ${index < count - 1 && item('down', 'down', 'Move down')}
  ${e.priority < 1000 && item('priority', 'plus', 'Raise priority', { priority: e.priority + 1 })}
  ${e.priority > -1000 && item('priority', 'minus', 'Lower priority', { priority: e.priority - 1 })}`;
}

/** Trying again helps only if something changed since the last failure.
 * @param {RowProps} props - Failed entry and lane commands
 * @returns {Markup} The retry or fix action available for the failed step
 */
function failedStep(props) {
  const { e, lane } = props;
  const { runs, manages } = laneRights(lane);
  if (beingFixed(e)) {
    return null;
  }
  if (!e.unchanged) {
    return runs && commander(props)('retry', 'rerun', 'Retry');
  }
  return manages && !e.fix && commander(props)('fix', 'wrench', 'Queue fix');
}

/** @param {RowProps} props - Failed entry and lane commands
 * @param {boolean} reviewFix - Whether the visible action is already Queue fix
 * @returns {Markup} Another recovery action available in the menu */
function recoveryItem(props, reviewFix) {
  const { e, lane } = props;
  const { runs, manages } = laneRights(lane);
  if (e.unchanged) {
    return null;
  }
  const item = commander(props, true);
  return reviewFix
    ? runs && item('retry', 'rerun', 'Retry')
    : manages && !e.fix && item('fix', 'wrench', 'Queue fix');
}

/** @param {RowProps} props - The queue entry and its commands
 * @param {boolean} reviewFix - Whether a new fix is the visible recovery action
 * @returns {Markup} The action that advances the entry */
function nextAction(props, reviewFix) {
  const { e, lane } = props;
  const { manages } = laneRights(lane);
  const button = commander(props);
  if (reviewFix) {
    return manages && button('fix', 'wrench', 'Queue fix');
  }
  if (e.state === 'failed') {
    return failedStep(props);
  }
  if (needsReconciliation(e)) {
    return (
      manages &&
      button('reconcile', 'refresh', 'Check remote history', {
        candidate: e.candidate,
      })
    );
  }
  return e.state === 'needs decision' && !e.landingDenied
    ? button('approve', 'check', 'Approve Land', {
        candidate: e.candidate,
        expected: e.base,
      })
    : null;
}

/**
 * @param {RowProps} props - Entry that somebody turned down
 * @returns {any} Markup for the withdraw control.
 */
function withdrawItem(props) {
  const { e, lane } = props;
  return (
    laneRights(lane).manages &&
    e.state === 'needs decision' &&
    e.turnedDown &&
    commander(props, true)('withdraw-rejection', 'rerun', 'Withdraw rejection')
  );
}

/** The next step stays visible. Everything else sits in the menu.
 * @param {RowProps} props - Entry and lane commands
 * @returns {Markup} The cell with the available actions for a merge entry
 */
export function rowActions(props) {
  const { e, index } = props;
  const button = commander(props);
  const failed = e.state === 'failed';
  const reviewFix =
    failed && !beingFixed(e) && !e.fix && isReviewRefusal(e.reason);
  return html`<${ActionsCell}>
    <span class="merge-next">${nextAction(props, reviewFix)}</span>
    <span class="merge-remove"
      >${removable(e) && button('remove', 'trash', 'Remove')}</span
    >
    <${Toggletip}
      label=${`Actions for ${mergeEntryName(e)}`}
      icon=${html`<${Icon} name="more" />`}
      class="merge-menu"
      closeOnSelect
      alignEnd
    >
      ${index >= 0 && orderItems(props)}
      ${failed && recoveryItem(props, reviewFix)} ${withdrawItem(props)}
      ${jobLink(e.review, 'search', 'View review')}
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
 * @returns {Markup} Selection counts and actions for eligible merge entries
 */
export function bulkActions(selected, { run, lane }, eligible, selection) {
  const clear = selection.clear;
  return html`<${BulkActionBar}
    enter=${selection.active ? undefined : selection.enter}
    count=${selected.length}
    total=${eligible.length}
    clear=${clear}
    selectAll=${() =>
      selection.pickAll(
        eligible.map(e => e.id),
        true
      )}
    actions=${commands(selected, { run, lane }, selection)}
    remove=${{
      label: 'Remove',
      noun: 'entry',
      plural: 'entries',
      description: `Entries leave the merge queue for ${lane.name} → ${lane.base}, keeping their jobs and branches.`,
      /** @param {boolean} all - Include all eligible lane entries
       * @returns {{title:string,detail:string}[]} Entries in the chosen scope */
      items: all =>
        (all ? eligible : selected).map(entry => ({
          title: mergeEntryName(entry),
          detail: entry.state,
        })),
      /** @param {boolean} all - Entire lane */
      run: async all => {
        await run('removeConfirmed', all ? eligible : selected);
        clear();
      },
    }}
  />`;
}

/** @param {any[]} selected - Removable entries
 * @param {(command:string,entries:any[])=>Promise<void>} apply - Runs one
 * @param {{runs:boolean,manages:boolean}} may - What the viewer does there
 * @returns {BulkAction[]} What gets failed entries going again */
function recoveries(selected, apply, { runs, manages }) {
  const retry = selected.filter(
    e => e.state === 'failed' && !beingFixed(e) && !e.unchanged
  );
  const fix = selected.filter(
    e => e.state === 'failed' && !e.fix && (!e.unchanged || !beingFixed(e))
  );
  const offered = [];

  if (runs) {
    offered.push({
      icon: 'rerun',
      label: 'Retry',
      count: retry.length,
      reason: retry.length ? null : 'Select failed entries that can retry.',
      run: apply.bind(null, 'retrySelected', retry),
    });
  }

  if (manages) {
    offered.push({
      icon: 'wrench',
      label: 'Queue fix',
      count: fix.length,
      reason: fix.length ? null : 'Select failed entries without a fix.',
      run: apply.bind(null, 'fixSelected', fix),
    });
  }

  return offered;
}

/** @param {any[]} selected - Removable entries
 * @param {Pick<TableProps,'run'|'lane'>} props - Existing lane commands
 * @param {Selection} selection - Mode and checks
 * @returns {BulkAction[]} Available operations by state */
function commands(selected, { run, lane }, selection) {
  const { runs, manages } = laneRights(lane);
  const waiting = selected.filter(e => e.state === 'waiting');
  const raise = waiting.filter(e => e.priority < 1000);
  const lower = waiting.filter(e => e.priority > -1000);
  /** @param {string} command - Lane operation
   * @param {any[]} entries - Eligible selection */
  async function apply(command, entries) {
    try {
      await run(command, entries);
    } finally {
      clear();
    }
  }
  /** Clears this lane.
   * @returns {void} No value
   */
  const clear = selection.clear;
  /** Raises only waiting entries below the maximum. */
  async function increase() {
    await apply('raiseSelected', raise);
    toast('Priority raised.', 'ok', async () => {
      await run('restorePriority', raise);
    });
  }
  return [
    {
      icon: 'top',
      label: 'Raise priority',
      count: raise.length,
      reason: raise.length
        ? null
        : 'Select waiting entries below maximum priority.',
      run: increase,
    },
    {
      icon: 'minus',
      label: 'Lower priority',
      count: lower.length,
      reason: lower.length
        ? null
        : 'Select waiting entries above minimum priority.',
      run: apply.bind(null, 'lowerSelected', lower),
    },
    ...recoveries(selected, apply, { runs, manages }),
  ];
}
