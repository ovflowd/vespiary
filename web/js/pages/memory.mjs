import { useState } from 'preact/hooks';

import { ActionButton } from '../components/buttons.mjs';
import { confirmAction } from '../components/dialog.mjs';
import { ChipsField, SearchField } from '../components/fields.mjs';
import { FilterChips } from '../components/filter-chips.mjs';
import { Icon } from '../components/icons.mjs';
import { FilterBar } from '../components/list-controls.mjs';
import { MemoryFiles } from '../components/memory-files.mjs';
import { MemoryList } from '../components/memory-list.mjs';
import { PagingFooter, useCursorList } from '../components/paging.mjs';
import { Skeleton } from '../components/skeleton.mjs';
import { PageHeader, Card, Empty, ErrorNotice } from '../components/ui.mjs';
import { api } from '../lib/api.mjs';
import { useResource } from '../lib/hooks.mjs';
import { html } from '../lib/html.mjs';
import {
  changeFilters,
  isFiltered,
  memoryCounts,
  memoryFilters,
  memoryQuery,
  scopes,
  statuses,
  writableScope,
} from '../lib/memory-filters.mjs';
import { location, href } from '../lib/router.mjs';
import { authState } from '../lib/session.mjs';
import { Editor, ProjectPicker, Retrieval } from './memory-dialogs.mjs';

/** @import {Filters} from '../lib/memory-filters.mjs' */
/** @import {Project} from '../components/project-link.mjs' */

/** @param {Filters} filters - Applied query */
const useMemoryData = filters => {
  const summary = useResource(
    signal =>
      api.post(
        '/memories',
        { action: 'list', limit: 1, facets: true },
        { signal }
      ),
    []
  );
  const { admin, personal, facets } = summary.data ?? {};
  const directory = useResource(
    async signal => {
      if (!admin) {
        return { people: [authState.value?.user?.person].filter(Boolean) };
      }
      return api.get('/people', { signal });
    },
    [admin]
  );
  const projects = useResource(signal => api.get('/projects', { signal }), []);
  const query = memoryQuery(filters);
  const list = useCursorList(
    JSON.stringify(query),
    async (cursor, signal) => {
      const offset = Number(cursor);
      const result = await api.post(
        '/memories',
        { ...query, offset, limit: 18 },
        { signal }
      );
      const end = offset + result.items.length;
      return { ...result, next: end < result.total ? String(end) : null };
    },
    []
  );
  return {
    query,
    summary,
    admin,
    personal,
    tags: facets?.tags ?? [],
    counts: memoryCounts(filters, facets?.counts ?? []),
    projects: /** @type {Project[]} */ (projects.data?.projects ?? []),
    people: directory.data?.people,
    list,
  };
};

/** Keep counts and autocomplete independent of the current page and search. */
const useMemoryPage = () => {
  const [filters, setFilters] = useState(() =>
    memoryFilters(location.value.query)
  );
  const [editing, setEditing] = useState(/** @type {any} */ (null));
  const [preview, setPreview] = useState(false);
  const data = useMemoryData(filters);
  const { summary, list, query } = data;
  /** @param {Partial<Filters>} patch - Explicit changes also clear the job link */
  const update = patch => setFilters(current => changeFilters(current, patch));
  /** Refresh visible rows even when the changed note is beyond page one. */
  const refresh = async () => {
    await Promise.all([summary.reload(), list.reload()]);
  };
  /** @param {string} action - Row operation
   * @param {any} item - Target memory
   */
  const change = async (action, item) => {
    if (action === 'delete') {
      const confirmed = await confirmAction({
        title: 'Delete memory?',
        body: 'This permanently removes the memory.',
        confirmLabel: 'Delete',
      });
      if (!confirmed) {
        return;
      }
    }
    await api.post('/memories', {
      action,
      id: item.id,
      pinned: action === 'pin' ? !item.pinned : undefined,
    });
    await refresh();
  };
  /** @param {string} scope - Destination
   * @param {string} project - Selected project
   * @param {string} status - Status to show
   */
  const reveal = (scope, project, status) => {
    const next = { ...memoryFilters(), scope, project, status };
    setFilters(next);
    void summary.reload();
    if (JSON.stringify(query) === JSON.stringify(memoryQuery(next))) {
      void list.reload();
    }
  };
  return {
    filters,
    update,
    /** Restore the default view. */
    clear: () => setFilters(memoryFilters()),
    ...data,
    change,
    editing,
    setEditing,
    preview,
    setPreview,
    reveal,
    refresh,
  };
};

/** @typedef {ReturnType<typeof useMemoryPage>} Page */

/** @param {{page:Page}} props - Shared filter state */
const Toolbar = ({ page }) => {
  const { filters, update, counts } = page;
  const scopeOptions = scopes.map(s => ({
    ...s,
    detail: html`<span class="chip-count">${counts[s.value]}</span>`,
  }));
  const statusOptions = statuses.map(s => ({
    ...s,
    detail:
      s.value === 'pending' && counts.pending
        ? html`<span class="memory-pending">${counts.pending}</span>`
        : null,
  }));
  return html`<div class="memory-toolbar">
    <${FilterBar} label="Memory filters">
      <div class="field">
        <span class="label">Scope</span>
        <${FilterChips}
          label="Memory scope"
          chips=${scopeOptions}
          value=${filters.scope}
          onChange=${(/** @type {string} */ scope) => update({ scope })}
        />
      </div>
      ${filters.scope === 'project' ? html`<${ProjectPicker} filter=${true} projects=${page.projects} value=${filters.project} onChange=${(/** @type {string} */ project) => update({ project })} />` : null}
      <div class="field">
        <span class="label">Status</span>
        <${FilterChips}
          label="Memory status"
          chips=${statusOptions}
          value=${filters.status}
          onChange=${(/** @type {string} */ status) => update({ status })}
        />
      </div>
      <${SearchField}
        label="Search"
        showIcon=${true}
        value=${filters.search}
        placeholder="Search memories"
        maxLength=${300}
        onChange=${(/** @type {string} */ search) => update({ search })}
      />
      <${ChipsField}
        label="Tags"
        compact=${true}
        suggestions=${page.tags}
        values=${filters.tags}
        onChange=${(/** @type {string[]} */ tags) => update({ tags })}
      />
      ${filters.id ? html`<button type="button" onClick=${() => update({})}>Show all</button>` : null}
    <//>
  </div>`;
};

/** Bind file operations to one writable destination, even in All.
 * @param {{page:Page,empty?:boolean}} props - Page actions
 */
const CreateActions = ({ page, empty }) => {
  const { admin, personal, filters, projects } = page;
  const scope = writableScope(filters.scope, admin, personal);
  if (!scope) {
    return null;
  }
  const projectId = scope === 'project' ? filters.project : undefined;
  const destination =
    projects.find(p => p.id === projectId)?.name ??
    projectId ??
    (scope === 'person' ? 'Mine' : 'Shared');
  const files =
    scope !== 'project' || projectId
      ? html`<${MemoryFiles}
          key=${projectId ?? scope}
          scope=${scope}
          projectId=${projectId}
          destination=${destination}
          status=${filters.status}
          importOnly=${empty}
          done=${() => page.reveal(scope, projectId ?? '', 'pending')}
        />`
      : null;
  const create = html`<button
    type="button"
    class="primary"
    onClick=${() => page.setEditing({ scope, projectId })}
  >
    <${Icon} name="plus" />New memory
  </button>`;
  return empty ? html`${create}${files}` : html`${files}${create}`;
};

/** @param {{page:Page}} props - Filtered results and creation permissions */
const NoResults = ({ page }) => {
  const filtered = isFiltered(page.filters);
  if (!filtered && page.summary.data?.total) {
    const pending = page.counts.pending > 0;
    return html`<${Card} class="memory-empty">
      <${Empty} title=${html`<${Icon} name="memory" />No active memories`}>
        <button
          type="button"
          onClick=${() => page.update({ status: pending ? 'pending' : 'archived' })}
        >
          ${pending ? 'Review suggestions' : 'Show archived memories'}
        </button>
      <//>
    <//>`;
  }
  return html`<${Card} class="memory-empty">
    <${Empty}
      title=${html`<${Icon} name=${filtered ? 'search' : 'memory'} />${filtered ? 'No memories match these filters' : 'No memories yet'}`}
    >
      ${filtered ? null : html`<p>Memories are reference notes that Vespiary adds to relevant jobs as context.</p>`}
      <div class="row">
        ${filtered ? html`<button type="button" onClick=${page.clear}>Clear filters</button>` : html`<${CreateActions} page=${page} empty=${true} />`}
      </div>
    <//>
  <//>`;
};

/** @param {{page:Page}} props - Current page */
const Results = ({ page }) => {
  const { list, projects, admin, personal, setEditing } = page;
  if (list.loading) {
    return html`<${Skeleton} />`;
  }
  if (!list.items.length) {
    return list.error ? null : html`<${NoResults} page=${page} />`;
  }
  return html`<${MemoryList}
    projects=${projects}
    people=${page.people}
    items=${list.items}
    admin=${admin}
    personal=${personal}
    edit=${setEditing}
    change=${page.change}
  />`;
};

/** Browse all readable memories, checking edit permissions per row. */
export const MemoryPage = () => {
  const page = useMemoryPage();
  const { editing, setEditing, list, admin, personal, projects, summary } =
    page;
  return html`<${PageHeader}
      title="Memory"
      description="Keep reference notes for future jobs."
    >
      ${admin ? html`<${ActionButton} class="memory-preview" label="Preview retrieval" tooltip=${true} opensDialog=${true} onClick=${() => page.setPreview(true)}><${Icon} name="sparkles" /><span>Preview retrieval</span><//>` : null}
      <${CreateActions} page=${page} />
    <//>
    <div class="stack">
      <${Toolbar} page=${page} />
      <${ErrorNotice} error=${summary.error} retry=${summary.reload} />
      <${ErrorNotice} error=${list.error} retry=${list.reload} />
      <${Results} page=${page} />
      ${list.paging.next || list.items.length > 18 ? html`<${PagingFooter} paging=${list.paging} endLabel="No more memories" />` : null}
    </div>
    ${
      editing
        ? html`<${Editor}
            item=${editing}
            projects=${projects}
            admin=${admin}
            personal=${personal}
            suggestions=${page.tags}
            close=${() => setEditing(null)}
            done=${(
              /** @type {string} */ scope,
              /** @type {string} */ project
            ) => {
              setEditing(null);
              if (editing.id) {
                void page.refresh();
              } else {
                page.reveal(scope, project, 'active');
              }
            }}
          />`
        : null
    }
    ${page.preview ? html`<${Retrieval} project=${page.filters.project} projects=${projects} close=${() => page.setPreview(false)} />` : null}`;
};

/** Show only references visible to this viewer.
 * @param {{job:any}} props - Current job
 */
export const MemoryLinks = ({ job }) => {
  const list = useResource(
    signal =>
      api.post(
        '/memories',
        { action: 'list', jobId: job.id, limit: 100 },
        { signal }
      ),
    [job.id, job.state]
  );
  return list.data?.items.length
    ? html`<div class="actions">
        Context
        ${list.data.items.map((/** @type {any} */ m) => html`<a href=${href(`/memory?${new URLSearchParams({ scope: m.scope, status: m.status, id: m.id, project: m.projectId ?? '' })}`)}>${m.title}</a>`)}
      </div>`
    : null;
};
