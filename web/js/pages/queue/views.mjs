import { FilterChips } from '../../components/filter-chips.mjs';
import { Tabs } from '../../components/tabs.mjs';
import { Badge, Empty, ErrorNotice, Loaded } from '../../components/ui.mjs';
import { api } from '../../lib/api.mjs';
import { useResource } from '../../lib/hooks.mjs';
import { html } from '../../lib/html.mjs';
import { mergeEntries, pending } from '../../lib/merge-queue.mjs';
import { isAdmin } from '../../lib/rights.mjs';
import { setQuery } from '../../lib/router.mjs';
import { MergePanel } from '../merge-queue.mjs';
import { JobsTable } from './jobs-table.mjs';
const JOB_FILTERS = [
  { value: 'active', label: 'Active' },
  { value: 'history', label: 'History' },
];

/**
 * Shows another view, with its own state filter, from its first page.
 *
 * @param {string} next - The view's id
 * @returns {void}
 */
const switchView = next =>
  setQuery({
    entry: null,
    base: null,
    view: next === 'active' ? null : next,
    state: null,
    before: null,
    after: null,
  });

/** @param {{queuedEntries:any[],merges:any,projectList:any[]}} props - Pending jobs across history pages */
function PendingJobs({ queuedEntries, merges, projectList }) {
  const matching = useResource(
    signal =>
      Promise.all(
        queuedEntries.map(e =>
          api.get(`/jobs/${encodeURIComponent(e.id)}`, { signal })
        )
      ),
    [queuedEntries.map(e => e.id).join(',')]
  );
  return html`<${ErrorNotice}
      error=${matching.error ?? merges.error}
    /><${Loaded}
      loading=${matching.loading || merges.loading}
      empty=${!matching.data?.length}
      fallback=${html`<${Empty} title="No jobs in the merge queue" />`}
    >
      <${JobsTable}
        active=${false}
        projects=${projectList}
        reload=${matching.reload}
        list=${(matching.data ?? []).map((job, i) => ({ ...job, merge: queuedEntries[i] }))}
    /><//> `;
}
/** @param {{merging:boolean,filtered:boolean,merges:any,view:string,children:any,projectList:any[]}} props - Queue lists */
export function QueueViews({
  merging,
  filtered,
  merges,
  view,
  children,
  projectList,
}) {
  const entries = mergeEntries(merges.data);
  const queuedEntries = entries.filter(pending);
  return html`
    ${
      isAdmin() &&
      html`<${Tabs}
        label="Queue views"
        value=${merging ? 'merge' : 'jobs'}
        onChange=${(/** @type {string} */ next) => switchView(next === 'jobs' ? view : next)}
        tabs=${[
          { id: 'jobs', label: 'Jobs' },
          {
            id: 'merge',
            label: html`Merge queue
              <${Badge} plain=${true}>${queuedEntries.length}<//>`,
          },
        ]}
      />`
    }
    ${
      merging
        ? html`<${MergePanel} resource=${merges} />`
        : html`<div
            role=${isAdmin() ? 'tabpanel' : undefined}
            id="panel-jobs"
            aria-labelledby=${isAdmin() ? 'tab-jobs' : undefined}
            class="stack"
          >
            <${FilterChips}
              label="Job views"
              value=${filtered ? 'in-merge' : view}
              onChange=${switchView}
              chips=${isAdmin() ? [...JOB_FILTERS, { value: 'in-merge', label: 'In merge queue' }] : JOB_FILTERS}
            />
            ${
              filtered
                ? html`<${PendingJobs}
                    queuedEntries=${queuedEntries}
                    merges=${merges}
                    projectList=${projectList}
                  />`
                : children
            }
          </div>`
    }
  `;
}
