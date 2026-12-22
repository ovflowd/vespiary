import { confirmAction } from '../components/dialog.mjs';
import { FilterChips } from '../components/filter-chips.mjs';
import { ProjectLink } from '../components/project-link.mjs';
import { RowAction } from '../components/row-actions.mjs';
import { SkeletonCard } from '../components/skeleton.mjs';
import { TruncatedText } from '../components/truncated-text.mjs';
import { Badge, Empty, Card, ErrorNotice, Loaded } from '../components/ui.mjs';
import { UserLink } from '../components/user-link.mjs';
import { api } from '../lib/api.mjs';
import { batchOptions } from '../lib/bulk.mjs';
import { plural } from '../lib/format.mjs';
import { useResource } from '../lib/hooks.mjs';
import { html } from '../lib/html.mjs';
import { afterRow } from '../lib/list-focus.mjs';
import { mergeEntries } from '../lib/merge-queue.mjs';
import { isAdmin } from '../lib/rights.mjs';
import { href, location, setQuery } from '../lib/router.mjs';
import { signIn } from '../lib/session.mjs';
import { iconLink, needsReconciliation } from './queue/merge-actions.mjs';
import { MergeTable, RetiredTable } from './queue/merge-table.mjs';
import {
  LANE_TABS,
  lanePrefix,
  laneView,
  tabChange,
} from './queue/merge-view.mjs';

/** Refresh positions and decisions while jobs run. */
export const useMergeQueue = () =>
  useResource(
    signal =>
      isAdmin() ? api.get('/merge-queue', { signal }) : Promise.resolve([]),
    [isAdmin()],
    { intervalMs: 10000 }
  );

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
      ${!resource.data?.length && html`<p>Enable branch pushes and set a default branch on a Git project to use the merge queue.</p>`}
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
  Retired: 'Nothing has left the queue yet',
};

/** @param {any} lane - Queue
 * @param {string} tab - Chosen tab
 * @param {boolean} approvals - Only work that waits for a decision
 * @returns {{entries:any[],live:any[],retired:any[]}} Rows of the tab, and the open and retired work */
function laneRows(lane, tab, approvals) {
  const live = mergeEntries([lane]).filter(e => e.category !== 'Retired');
  const retired = /** @type {any[]} */ (lane.entries)
    .filter(e => e.category === 'Retired')
    .map(e => ({ ...e, commitRoot: lane.commitRoot, target: lane.base }));
  if (approvals) {
    const entries = live.filter(e => e.state === 'needs decision');
    return { entries, live, retired };
  }
  const open = live.filter(e => tab === 'Active' || e.category === tab);
  return { entries: tab === 'Retired' ? retired : open, live, retired };
}

/** @param {{lane:any, project:any, prefix:string, approvals:boolean,reload:()=>Promise<void>}} props - One target branch */
function MergeLane({ lane, project, prefix, approvals, reload }) {
  const { tab, target } = laneView(location.value.query, lane, prefix);
  const { entries, live, retired } = laneRows(lane, tab, approvals);
  const blocked = live.some(needsReconciliation);
  const paused = blocked || lane.paused;
  const landing = live.some(e => e.state === 'landing');
  const chips = LANE_TABS.map(value => {
    const open =
      value === 'Active' ? live : live.filter(e => e.category === value);
    return {
      value,
      label: value,
      detail: value === 'Retired' ? retired.length : open.length,
    };
  });
  const run = commands(lane, reload);
  const automatic = lane.automatic
    ? 'Stop queuing reviewed work'
    : 'Queue reviewed work';
  const toggle = html`<${RowAction}
    primary
    labelled
    icon=${lane.automatic ? 'stop' : 'plus'}
    label=${automatic}
    title=${automatic}
    onClick=${() => run(lane.automatic ? 'manual' : 'automatic')}
  />`;
  const history = tab === 'Retired' && !approvals;
  const Table = history ? RetiredTable : MergeTable;
  return html`<${Card}
    flush
    class="merge-lane"
    label=${`${lane.name} → ${lane.base}`}
  >
    <${Toolbar}
      ...${{ lane, project, paused, landing, blocked, approvals, run, toggle, entries }}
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
    ${entries.length ? html`<${Table} key=${tab} ...${{ project, run, lane, prefix, target, entries }} />` : !approvals && html`<${Empty} title=${EMPTY[tab]}>${tab === 'Active' && !lane.automatic && toggle}<//>`}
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

/** @param {string} id - Reviewed job
 * @param {object} extra - Target branch and candidate */
async function confirmOutcome(id, extra) {
  const { tip, outcome, explanation } = await api.post('/merge-queue', {
    action: 'inspect',
    id,
    ...extra,
  });
  const confirmed = await confirmAction({
    title: `Reconcile ${id}?`,
    body: html`<p>Remote tip <code>${tip}</code></p>
      <p>Verified outcome <code>${outcome}</code></p>
      <p>${explanation}</p>`,
    confirmLabel: outcome === 'not-landed' ? 'Requeue' : 'Mark as landed',
  });
  return confirmed ? outcome : undefined;
}

/** @param {any} lane - Branch
 * @param {any[]} items - Entries to remove
 * @returns {Promise<boolean>} Whether the owner confirmed */
function confirmRemoval(lane, items) {
  return confirmAction({
    title:
      items.length === 1
        ? `Remove “${items[0].title || items[0].id}”?`
        : `Remove ${items.length} selected entries?`,
    body: `This removes work from the merge queue for ${lane.name} → ${lane.base}. The jobs and branches are kept.`,
    confirmLabel: 'Remove',
    danger: true,
  });
}

/** @param {any} lane - Branch
 * @param {()=>Promise<void>} reload - Refresh after edits */
function commands(lane, reload) {
  /** @param {string} action - Queue command
   * @param {any[]} [items] - Entries, or the lane itself
   * @param {object} [extra] - Command arguments */
  async function run(action, items = [{ id: lane.project }], extra = {}) {
    if (action === 'remove') {
      const ok = await confirmRemoval(lane, items);
      if (!ok) {
        return;
      }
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

/** @param {any} props - Branch policy and controls */
function Toolbar({
  lane,
  project,
  paused,
  landing,
  blocked,
  approvals,
  run,
  toggle,
  entries,
}) {
  const pause = paused ? 'Resume' : 'Pause';

  const owner = lane.landingLock?.owner;
  const updating = owner ? `Landing · ${owner}` : 'Landing';
  const status = landing ? updating : 'Active';
  const tone = landing ? 'info' : 'ok';
  return html` <div class="row control-row merge-toolbar" data-size="small">
    <h2 class="job-line">
      <${ProjectLink} project=${project} fallback=${lane.name} /> →
      <${TruncatedText} text=${lane.base}><span>${lane.base}</span><//>
    </h2>
    <${Badge}
      tone=${paused ? 'warn' : tone}
      detail=${blocked ? 'Needs owner reconciliation' : undefined}
      >${paused ? 'Paused' : status}<//
    >
    ${policies(lane)}
    <span class="spacer"></span>
    ${
      approvals
        ? lane.approvalMode === 'standing' &&
          html`<${RowAction}
              labelled
              icon="check"
              label=${`Approve for ${lane.approvalHours} h`}
              title=${`Approve automatic landing for work reviewed in the next ${lane.approvalHours} h`}
              onClick=${() => run('grant', undefined, { hours: lane.approvalHours })}
            /><${RowAction}
              labelled
              icon="cancel"
              label="Revoke"
              title="Revoke"
              onClick=${() => run('revoke')}
            /> `
        : html` ${!blocked && html`<${RowAction} label=${pause} title=${pause} icon=${paused ? 'play' : 'pause'} onClick=${() => run(paused ? 'resume' : 'pause')} />`}
          ${(entries.length > 0 || lane.automatic) && toggle}
          ${iconLink(href(`/settings/mergeQueue?project=${encodeURIComponent(lane.project)}`), 'settings', 'Merge queue settings')}`
    }
  </div>`;
}

/** @param {any} lane - Current grant and required checks */
function policies(lane) {
  const grant = lane.grant?.until > Date.now();
  return html`
    ${grant ? html`<${Badge} tone="ok" title=${new Date(lane.grant.until).toLocaleString()}>Approved by <${UserLink} actor=${lane.grant.actor} via="web" /><//>` : html`<${Badge} plain detail="An owner must approve each candidate before landing.">Per-entry approval<//>`}
    <${Badge}
      plain
      detail=${lane.requireSignature ? 'Unsigned candidates cannot land.' : undefined}
      >${lane.requireSignature ? 'Signature required' : 'Signature optional'}<//
    >
    <${Badge}
      plain
      detail=${lane.checks.map((/** @type {string[]} */ c) => c.join(' ')).join(', ')}
      >${plural(lane.checks.length, 'check')}<//
    >
  `;
}
