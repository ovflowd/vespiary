import { useState } from 'preact/hooks';

import { BulkResults } from '../../components/bulk-results.mjs';
import { Disclosure } from '../../components/disclosure.mjs';
import { FilterChips } from '../../components/filter-chips.mjs';
import { Icon } from '../../components/icons.mjs';
import { RowAction } from '../../components/row-actions.mjs';
import { SkeletonCard } from '../../components/skeleton.mjs';
import { JobTitle } from '../../components/truncated-text.mjs';
import { Card } from '../../components/ui/card.mjs';
import { Empty } from '../../components/ui/empty.mjs';
import { ErrorNotice } from '../../components/ui/error-notice.mjs';
import { Loaded } from '../../components/ui/loaded.mjs';
import { Time } from '../../components/ui/time.mjs';
import { api } from '../../lib/api.mjs';
import { batchOptions, runBatch } from '../../lib/bulk.mjs';
import { sentenceCase } from '../../lib/format.mjs';
import { html } from '../../lib/html.mjs';
import { afterRow } from '../../lib/list-focus.mjs';
import { mergeEntries } from '../../lib/merge-queue.mjs';
import { beingFixed, dropReason } from '../../lib/merge-reasons.mjs';
import { focusPageTitle } from '../../lib/page-focus.mjs';
import { useMergeQueue } from '../../lib/queue-resource.mjs';
import { useProjects } from '../../lib/resources.mjs';
import { href, jobPath, location, setQuery } from '../../lib/router.mjs';
import { ApproveWaiting, waitingDecisions } from './grant-controls.mjs';
import { laneRights, needsReconciliation } from './merge-actions.mjs';
import {
  confirmFailed,
  confirmLanding,
  confirmOutcome,
  confirmRemoval,
} from './merge-confirm.mjs';
import { hasGrant, MergeHead } from './merge-head.mjs';
import { MergeTable, RetiredTable } from './merge-table.mjs';
import { LANE_TABS, lanePrefix, laneView, tabChange } from './merge-view.mjs';

/** @import { Markup } from '../../types.d.ts' */
/** @import { BulkResult } from '../../components/bulk-results.mjs' */

/**
 * @param {{approvals?:boolean}} props - Show project grants on Approvals.
 * @returns {Markup} The merge lanes loaded for the current view
 */
export function MergeQueue({ approvals = false }) {
  const resource = useMergeQueue();
  const projects = useProjects();
  return html`<${MergeList}
    resource=${resource}
    projects=${projects.data?.projects}
    approvals=${approvals}
  />`;
}
/**
 * @param {{resource:any,projects?:any[],approvals?:boolean}} props - Loaded queues
 * @returns {Markup} Merge lane cards or the applicable loading, error, or empty
 * state
 */
export function MergeList({ resource, projects = [], approvals = false }) {
  const lanes = resource.data ?? [];
  const [results, setResults] = useState(/** @type {BulkResult[]} */ ([]));
  // One queue with a grant keeps the joint approval in its header.
  // The Approvals page is for deciding: its joint approval stays in view.
  const inHeader = !approvals && lanes.length === 1 && hasGrant(lanes[0]);
  const more =
    inHeader && waitingDecisions(lanes).length > 0
      ? html`<${ApproveWaiting}
          inline
          lanes=${lanes}
          reload=${resource.reload}
          report=${setResults}
        />`
      : undefined;
  return html`<div class="stack">
    <${ErrorNotice} error=${resource.error} />
    ${!inHeader && html`<${ApproveWaiting} lanes=${lanes} reload=${resource.reload} report=${setResults} />`}
    <${BulkResults}
      label="Landing approval results"
      verb="approved"
      results=${results}
      dismiss=${() => {
        setResults([]);
        focusPageTitle();
      }}
    />
    <${Loaded}
      loading=${resource.loading}
      skeleton=${html`<${SkeletonCard} shape="table" columns=${5} label="Loading merge queue" />`}
    >
      ${!resource.data?.length && html`<p>Turn on the merge queue in <a href=${href('/settings/mergeQueue')}>Merge queue settings</a>, then enable branch pushes and set a default branch on a Git project.</p>`}
      ${resource.data?.map((/** @type {any} */ lane) => html`<${MergeLane} key=${lane.key} lane=${lane} project=${projects.find(p => p.id === lane.project)} prefix=${lanePrefix(lane, resource.data.length)} approvals=${approvals} reload=${resource.reload} more=${more} />`)}
    <//>
  </div>`;
}

/** What an empty tab says.
 * @type {Record<string,string>} */
const EMPTY = {
  Active: 'Nothing in the queue',
  Waiting: 'Nothing is waiting',
  Landing: 'Nothing is landing',
  Failed: 'Nothing has failed',
  History: 'Nothing has left the queue yet',
};

/** @param {any} lane - Queue
 * @param {string} tab - Chosen tab
 * @param {boolean} approvals - Only work that waits for a decision
 * @returns {{entries:any[],live:any[]}} Rows of the tab, and the open work */
function laneRows(lane, tab, approvals) {
  const live = mergeEntries([lane]).filter(e => e.category !== 'Retired');
  if (approvals) {
    return { entries: live.filter(e => e.state === 'needs decision'), live };
  }
  if (tab === 'History') {
    const retired = /** @type {any[]} */ (lane.entries)
      .filter(e => e.category === 'Retired')
      .map(e => ({ ...e, commitRoot: lane.commitRoot, target: lane.base }));
    return { entries: retired, live };
  }
  const entries = live.filter(e =>
    tab === 'Active' ? e.state !== 'failed' : e.category === tab
  );
  return { entries, live };
}

/** The actions for all failed work of the Failed tab, whose chip counts it.
 * Each sends one request for the whole group. Work that waits for someone to
 * reconcile it is in that tab too, but is not part of the group.
 * @param {{entries:any[],lane:any,run:ReturnType<typeof commands>}} props - Rows of the tab
 * @returns {Markup} The bulk retry and fix controls, or null when unavailable
 */
function FailedActions({ entries, lane, run }) {
  const failed = entries.filter(e => e.state === 'failed');
  if (!failed.length || !laneRights(lane).runs) {
    return null;
  }

  return html`<div
    class="row control-row merge-failed-actions"
    data-size="small"
  >
    ${
      failed.some(e => !beingFixed(e)) &&
      html`<${RowAction}
        labelled
        icon="rerun"
        label="Retry all"
        title="Retry all"
        onClick=${() => run('retry-failed')}
      />`
    }
    <${RowAction}
      labelled
      danger
      icon="trash"
      label="Remove all failed"
      title="Remove all failed"
      onClick=${() => run('remove-failed')}
    />
  </div>`;
}

/**
 * @param {{lane:any, project:any, prefix:string, approvals:boolean,reload:()=>Promise<void>,more?:Markup}} props - One target branch
 * @returns {Markup} One lane's header, view tabs, and entries
 */
function MergeLane({ lane, project, prefix, approvals, reload, more }) {
  const { tab, target } = laneView(location.value.query, lane, prefix);
  const { entries, live } = laneRows(lane, tab, approvals);
  const blocked = live.some(needsReconciliation);
  const paused = blocked || lane.paused;
  const landing = live.some(e => e.state === 'landing');
  const chips = LANE_TABS.map(value => {
    const { entries: rows } = laneRows(lane, value, false);
    return { value, label: value, detail: rows.length };
  });
  const run = commands(lane, reload);
  const history = tab === 'History' && !approvals;
  const Table = history ? RetiredTable : MergeTable;
  /** @param {string} next - Tab to open
   * @returns {void} Moves the card to it */
  const show = next => setQuery(tabChange(next, prefix, target));
  return html`<${Card}
    flush
    class="merge-lane"
    label=${`${lane.name} → ${lane.base}`}
  >
    <${MergeHead}
      ...${{ lane, project, paused, landing, blocked, approvals, run, reload, show, more }}
    />
    ${
      !approvals &&
      html`<div class="row merge-toolbar control-row" data-size="small">
          <${FilterChips}
            label="Queue status"
            chips=${chips}
            value=${tab}
            onChange=${show}
          />
          ${tab === 'Failed' && html`<${FailedActions} ...${{ entries, lane, run }} />`}
        </div>
        ${tab === 'Active' && html`<${Refused} refused=${lane.refused ?? []} />`}`
    }
    ${entries.length ? html`<${Table} key=${tab} ...${{ project, run, lane, prefix, target, entries }} />` : !approvals && html`<${Empty} title=${EMPTY[tab]}>${tab === 'Active' && lane.automatic === false && laneRights(lane).manages && html`<p>Turn on “Queue reviewed work”, the ${html`<${Icon} name="queue" />`} button above, to add work as soon as its review approves it.</p>`}<//>`}
  <//>`;
}
/** Approved work the queue did not take. A manual queue can have many.
 * @param {{refused:{id:string,title:string,reason:string,at:number}[]}} props - Newest first
 * @returns {any} Markup for the refused work, or nothing.
 */
function Refused({ refused }) {
  const title = 'Approved, but not queued';
  return refused.length
    ? html`<${Disclosure}
        class="merge-refused"
        label=${`${title} (${refused.length})`}
        open=${refused.length < 4}
      >
        <ul class="bar-list" aria-label=${title}>
          ${refused.map(
            r =>
              html`<li key=${r.id} class="merge-work">
                <${JobTitle} job=${r} href=${href(jobPath(r.id))} />
                <span class="small muted"
                  >${sentenceCase(dropReason(r.reason))} · <${Time} at=${r.at}
                /></span>
              </li>`
          )}
        </ul>
      <//>`
    : null;
}
/**
 * @param {{resource:any,projects:any[]}} props - Shared queue data
 * @returns {Markup} The merge queue content in its queue tab panel
 */
export const MergePanel = ({ resource, projects }) =>
  html`<div role="tabpanel" id="panel-merge" aria-labelledby="tab-merge">
    <${MergeList} projects=${projects} resource=${resource} />
  </div>`;

/**
 * @param {string} action - Queue command
 * @param {string} id - Project or job
 * @param {object} extra - Target and command arguments
 * @param {ReturnType<typeof batchOptions>} [options] - Selection audit
 * @returns {Promise<boolean>} Whether the command was confirmed and submitted
 */
async function applyCommand(action, id, extra, options) {
  let outcome;
  if (action === 'reconcile') {
    outcome = await confirmOutcome(id, extra);
    if (!outcome) {
      return false;
    }
  }
  await api.post('/merge-queue', { action, id, ...extra, outcome }, options);
  return true;
}

/** @param {string} action - Queue command
 * @param {any} lane - Branch
 * @param {any[]} items - Entries it is for
 * @returns {Promise<boolean>|boolean} Whether to go on, true for a command without a question */
function confirmCommand(action, lane, items) {
  if (action === 'remove') {
    return confirmRemoval(lane, items);
  }
  return action === 'approve' ? confirmLanding(lane, items[0]) : true;
}

/** @param {any} lane - Branch
 * @param {string} action - Command for the whole group
 * @param {()=>Promise<void>} reload - Refresh after the edit */
async function changeFailed(lane, action, reload) {
  const target = { action, id: lane.project, base: lane.base };
  const { entries } = await api.post('/merge-queue', {
    ...target,
    previewFailed: true,
  });
  if (!entries.length) {
    throw new Error(
      action === 'retry-failed'
        ? 'No failed entries that can be retried.'
        : 'No failed entries to remove.'
    );
  }
  const ok = await confirmFailed(lane, action, entries);
  if (!ok) {
    return;
  }
  try {
    await api.post('/merge-queue', {
      ...target,
      failedIds: entries.map((/** @type {{id:string}} */ entry) => entry.id),
    });
  } finally {
    await reload();
  }
}

/** @param {any} lane - Branch
 * @param {()=>Promise<void>} reload - Refresh after edits
 * @returns {(action: string, items?: {id: string}[], extra?: object) => Promise<void>}
 * A handler that runs a lane command on the chosen entries
 */
function commands(lane, reload) {
  /** @param {string} action - Queue command
   * @param {any[]} [items] - Entries, or the lane itself
   * @param {object} [extra] - Command arguments */
  async function run(action, items = [{ id: lane.project }], extra = {}) {
    if (action.endsWith('-failed')) {
      await changeFailed(lane, action, reload);
      return;
    }
    const ok = await confirmCommand(action, lane, items);
    if (!ok) {
      return;
    }
    const focus =
      action === 'remove' || action === 'approve'
        ? afterRow('.merge-lane tr[data-row]', items[0].id, 'button')
        : undefined;
    try {
      const options = [
        'removeConfirmed',
        'restorePriority',
        'raiseSelected',
        'lowerSelected',
        'retrySelected',
        'fixSelected',
      ].includes(action)
        ? batchOptions(items.length)
        : undefined;
      await runBatch(items, async item => {
        const restore = action === 'restorePriority';
        const command = [
          'restorePriority',
          'raiseSelected',
          'lowerSelected',
        ].includes(action)
          ? 'priority'
          : action.replace(/Selected$/, '');
        const args =
          command === 'priority'
            ? {
                priority:
                  item.priority +
                  (action === 'lowerSelected' ? -1 : Number(!restore)),
              }
            : {};
        await applyCommand(
          command === 'removeConfirmed' ? 'remove' : command,
          item.id,
          {
            base: lane.base,
            ...args,
            ...extra,
          },
          options
        );
      });
    } finally {
      await reload();
    }
    focus?.();
  }

  return run;
}
