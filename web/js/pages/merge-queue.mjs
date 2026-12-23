import { useState } from 'preact/hooks';

import { Disclosure } from '../components/disclosure.mjs';
import { FilterChips } from '../components/filter-chips.mjs';
import { RowAction } from '../components/row-actions.mjs';
import { SkeletonCard } from '../components/skeleton.mjs';
import { Empty, Card, ErrorNotice, Loaded } from '../components/ui.mjs';
import { api } from '../lib/api.mjs';
import { batchOptions } from '../lib/bulk.mjs';
import { plural } from '../lib/format.mjs';
import { useResource } from '../lib/hooks.mjs';
import { html } from '../lib/html.mjs';
import { afterRow } from '../lib/list-focus.mjs';
import { mergeEntries } from '../lib/merge-queue.mjs';
import { beingFixed } from '../lib/merge-reasons.mjs';
import { useMergeQueue } from '../lib/queue-resource.mjs';
import { href, location, setQuery } from '../lib/router.mjs';
import { signIn } from '../lib/session.mjs';
import { needsReconciliation } from './queue/merge-actions.mjs';
import {
  confirmFailed,
  confirmLanding,
  confirmOutcome,
  confirmRemoval,
} from './queue/merge-confirm.mjs';
import { MergeHead } from './queue/merge-head.mjs';
import { MergeTable, RetiredTable } from './queue/merge-table.mjs';
import {
  LANE_TABS,
  lanePrefix,
  laneView,
  tabChange,
} from './queue/merge-view.mjs';

/** @param {{approvals?:boolean}} props - Show project grants on Approvals. */
export function MergeQueue({ approvals = false }) {
  const resource = useMergeQueue();
  const projects = useResource(signal => api.get('/projects', { signal }), []);
  return html`<${MergeList}
    resource=${resource}
    projects=${projects.data?.projects}
    approvals=${approvals}
  />`;
}
/** @param {{resource:any,projects?:any[],approvals?:boolean}} props - Loaded queues */
export function MergeList({ resource, projects = [], approvals = false }) {
  return html`<div class="stack">
    <${ErrorNotice} error=${resource.error} />
    <${Loaded}
      loading=${resource.loading}
      skeleton=${html`<${SkeletonCard} shape="table" columns=${5} label="Loading merge queue" />`}
    >
      ${!resource.data?.length && html`<p>Turn on the merge queue in <a href=${href('/settings/mergeQueue')}>Merge queue settings</a>, then enable branch pushes and set a default branch on a Git project.</p>`}
      ${resource.data?.map((/** @type {any} */ lane) => html`<${MergeLane} key=${lane.key} lane=${lane} project=${projects.find(p => p.id === lane.project)} prefix=${lanePrefix(lane, resource.data.length)} approvals=${approvals} reload=${resource.reload} />`)}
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
 * @returns {{entries:any[],live:any[],failed:any[]}} Rows of the tab, and the open and failed work */
function laneRows(lane, tab, approvals) {
  const live = mergeEntries([lane]).filter(e => e.category !== 'Retired');
  const retired = /** @type {any[]} */ (lane.entries)
    .filter(e => e.category === 'Retired')
    .map(e => ({ ...e, commitRoot: lane.commitRoot, target: lane.base }));
  if (approvals) {
    const entries = live.filter(e => e.state === 'needs decision');
    return { entries, live, failed: [] };
  }
  const failed = live.filter(e => e.state === 'failed');
  const open = live.filter(e =>
    tab === 'Active' ? e.state !== 'failed' : e.category === tab
  );
  return { entries: tab === 'History' ? retired : open, live, failed };
}

/** Failures stay out of the way until someone opens them. Both actions send
 * one request for the whole group.
 * @param {{failed:any[],run:ReturnType<typeof commands>,children?:any}} props - Failed work and, unless its tab already shows it, its table */
function FailedGroup({ failed, run, children }) {
  const [open, setOpen] = useState(false);
  if (!failed.length) {
    return null;
  }
  const retry = failed.filter(e => !beingFixed(e));
  return html`<div class="row control-row merge-toolbar" data-size="small">
      <strong
        >${plural(failed.length, 'failed entry', 'failed entries')}</strong
      >
      <span class="spacer"></span>
      ${
        retry.length > 0 &&
        html`<${RowAction}
          labelled
          icon="rerun"
          label="Retry all"
          title="Retry all"
          onClick=${() => run('retry-failed', retry)}
        />`
      }
      <${RowAction}
        labelled
        danger
        icon="trash"
        label="Remove all failed"
        title="Remove all failed"
        onClick=${() => run('remove-failed', failed)}
      />
    </div>
    ${
      children &&
      html`<${Disclosure}
        label=${open ? 'Hide failed work' : 'Show failed work'}
        open=${open}
        onToggle=${(/** @type {any} */ event) => setOpen(event.currentTarget.open)}
        >${open && children}<//
      >`
    }`;
}

/** @param {{lane:any, project:any, prefix:string, approvals:boolean,reload:()=>Promise<void>}} props - One target branch */
function MergeLane({ lane, project, prefix, approvals, reload }) {
  const { tab, target } = laneView(location.value.query, lane, prefix);
  const { entries, live, failed } = laneRows(lane, tab, approvals);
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
  return html`<${Card}
    flush
    class="merge-lane"
    label=${`${lane.name} → ${lane.base}`}
  >
    <${MergeHead}
      ...${{ lane, project, paused, landing, blocked, approvals, run }}
    />
    ${
      !approvals &&
      html`<div class="row merge-toolbar control-row" data-size="small">
        <${FilterChips}
          label="Queue status"
          chips=${chips}
          value=${tab}
          onChange=${(/** @type {string} */ next) => setQuery(tabChange(next, prefix, target))}
        />
      </div>`
    }
    ${tab === 'Failed' && html`<${FailedGroup} ...${{ failed, run }} />`}
    ${entries.length ? html`<${Table} key=${tab} ...${{ project, run, lane, prefix, target, entries }} />` : !approvals && html`<${Empty} title=${EMPTY[tab]}>${tab === 'Active' && !lane.automatic && html`<p>Turn on “Queue reviewed work” to add work as soon as its review approves it.</p>`}<//>`}
    ${
      tab === 'Active' &&
      html`<${FailedGroup} ...${{ failed, run }}
        ><${MergeTable}
          ...${{ project, run, lane, entries: failed }}
          prefix=${`${prefix}failed-`}
          target=${null}
      /><//>`
    }
  <//>`;
}
/** @param {{resource:any,projects:any[]}} props - Shared queue data */
export const MergePanel = ({ resource, projects }) =>
  html`<div role="tabpanel" id="panel-merge" aria-labelledby="tab-merge">
    <${MergeList} projects=${projects} resource=${resource} />
  </div>`;

/**
 * @param {string} action - Queue command
 * @param {string} id - Project or job
 * @param {object} extra - Target and command arguments
 * @param {ReturnType<typeof batchOptions>} [options] - Selection audit
 */
async function applyCommand(action, id, extra, options) {
  let outcome;
  if (action === 'reconcile') {
    outcome = await confirmOutcome(id, extra);
    if (!outcome) {
      return false;
    }
  }
  if (['approve', 'grant', 'reconcile'].includes(action)) {
    await signIn();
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
 * @param {number} count - Failed entries it changes
 * @param {()=>Promise<void>} reload - Refresh after the edit */
async function changeFailed(lane, action, count, reload) {
  const ok = await confirmFailed(lane, action, count);
  if (!ok) {
    return;
  }
  try {
    await applyCommand(action, lane.project, { base: lane.base });
  } finally {
    await reload();
  }
}

/** @param {any} lane - Branch
 * @param {()=>Promise<void>} reload - Refresh after edits */
function commands(lane, reload) {
  /** @param {string} action - Queue command
   * @param {any[]} [items] - Entries, or the lane itself
   * @param {object} [extra] - Command arguments */
  async function run(action, items = [{ id: lane.project }], extra = {}) {
    if (action.endsWith('-failed')) {
      await changeFailed(lane, action, items.length, reload);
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
      ].includes(action)
        ? batchOptions(items.length)
        : undefined;
      for (const item of items) {
        const restore = action === 'restorePriority';
        const command =
          restore || action === 'raiseSelected' ? 'priority' : action;
        const args =
          command === 'priority'
            ? { priority: item.priority + Number(!restore) }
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
      }
    } finally {
      await reload();
    }
    focus?.();
  }

  return run;
}
