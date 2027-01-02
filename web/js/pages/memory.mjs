import { useState } from 'preact/hooks';

import { IconButton } from '../components/buttons/icon-button.mjs';
import { SearchField } from '../components/fields/search-field.mjs';
import { FilterChips } from '../components/filter-chips.mjs';
import { FilteredEmpty } from '../components/filtered-empty.mjs';
import { Icon } from '../components/icons.mjs';
import { FilterBar } from '../components/list-controls.mjs';
import { MemoryFiles } from '../components/memory-files.mjs';
import { MemoryHistory } from '../components/memory-history.mjs';
import { MemoryList } from '../components/memory-list.mjs';
import { changeMemories } from '../components/memory-selection.mjs';
import { SkeletonCard } from '../components/skeleton.mjs';
import { TagInput } from '../components/tag-input.mjs';
import { Card } from '../components/ui/card.mjs';
import { Empty } from '../components/ui/empty.mjs';
import { ErrorNotice } from '../components/ui/error-notice.mjs';
import { PageHeader } from '../components/ui/page-header.mjs';
import { api } from '../lib/api.mjs';
import { batchOptions, runBatch } from '../lib/bulk.mjs';
import { html } from '../lib/html.mjs';
import {
  activeFilters,
  changeFilters,
  isFiltered,
  memoryCommand,
  memoryCounts,
  memoryFilters,
  memoryParams,
  memoryQuery,
  scopes,
  statuses,
  writableScope,
} from '../lib/memory-filters.mjs';
import { useProjects } from '../lib/resources.mjs';
import { location, navigate } from '../lib/router.mjs';
import { refreshStatus } from '../lib/status.mjs';
import { useResource } from '../lib/use-resource.mjs';
import { confirmChange, Editor, ProjectPicker } from './memory/dialogs.mjs';
import { useMemoryPages, useSuggestionStatus } from './memory/pages.mjs';
import { Retrieval } from './memory/retrieval.mjs';

/** @import { Markup, Resource } from '../types.d.ts' */
/**
 * @typedef {{
 * id?: string;
 * scope: string;
 * projectId?: string;
 * title?: string;
 * body?: string;
 * tags?: string[]
 * }} MemoryItem
 */
/** @import { Dispatch, StateUpdater } from 'preact/hooks' */
/**
 * @typedef {{scope: string; status: string; projectId?: string; count: number}}
 * MemoryCount
 */
/**
 * @typedef {{total: number; admin: boolean; personal: boolean; facets?:
 * {counts: MemoryCount[]; tags: string[]}}} MemorySummary
 */

/** @import {Filters} from '../lib/memory-filters.mjs' */
/** @import {Project} from '../components/project-link.mjs' */

/**
 * @param {Filters} filters - Applied query
 * @returns {{
 * query: ReturnType<typeof memoryQuery>;
 * summary: Resource<MemorySummary>;
 * admin: boolean;
 * personal: boolean;
 * groups: MemoryCount[];
 * tags: string[];
 * counts: Record<string, number>;
 * projects: Project[];
 * list: ReturnType<typeof useMemoryPages>
 * }} Filtered memories, facet counts, and their data resources
 */
const useMemoryData = filters => {
  const summary = useResource(
    signal =>
      api.post(
        '/memories',
        { action: 'list', limit: 1, facets: true },
        { signal }
      ),
    [],
    { events: ['changed.memory'], intervalMs: 60_000 }
  );
  const { admin, personal, facets } = summary.data ?? {};
  const projects = useProjects();
  const query = memoryQuery(filters);
  const list = useMemoryPages(query);
  return {
    query,
    summary,
    admin,
    personal,
    groups: facets?.counts ?? [],
    tags: facets?.tags ?? [],
    counts: memoryCounts(filters, facets?.counts ?? []),
    projects: /** @type {Project[]} */ (projects.data?.projects ?? []),
    list,
  };
};

/** @param {Filters} next - View to restore on reload */
const setFilters = next => {
  const { path, query } = location.value;
  const search = memoryParams(next, query).toString();
  navigate(search ? `${path}?${search}` : path, {
    replace: true,
    keepFocus: true,
  });
};

/**
 * @param {Partial<Filters>} patch - Explicit changes also clear the job link
 * @returns {void} No value
 */
const updateFilters = patch =>
  setFilters(changeFilters(memoryFilters(location.value.query), patch));

/** Keep counts and autocomplete independent of the current page and search.
 * @returns {ReturnType<typeof useMemoryData> & {
 * filters: Filters;
 * update: (patch: Partial<Filters>) => void;
 * clear: () => void;
 * change: (action: string, item: MemoryItem) => Promise<boolean>;
 * editing: MemoryItem | null;
 * setEditing: Dispatch<StateUpdater<MemoryItem | null>>;
 * history: MemoryItem | null;
 * setHistory: Dispatch<StateUpdater<MemoryItem | null>>;
 * revision: number;
 * reveal: (scope: string, project: string, status: string) => void;
 * refresh: () => Promise<void>
 * }} Memory data, filters, and controls for editing and viewing history
 */
const useMemoryPage = () => {
  const filters = memoryFilters(location.value.query);
  const [editing, setEditing] = useState(/** @type {any} */ (null));
  const [history, setHistory] = useState(/** @type {any} */ (null));
  const [revision, setRevision] = useState(0);
  const data = useMemoryData(filters);
  const { summary, list, query } = data;
  useSuggestionStatus(summary.data?.facets?.counts, filters.status, () => {
    updateFilters({ status: 'active' });
  });
  /** Refresh visible rows even when the changed note is beyond page one. */
  const refresh = async () => {
    setRevision(value => value + 1);
    await Promise.all([summary.reload(), list.reload(), refreshStatus()]);
  };
  /** @param {string} action - Row operation
   * @param {any} item - Target memory
   * @returns {Promise<boolean>} False when not confirmed
   */
  const change = async (action, item) => {
    const confirmed = await confirmChange(action, item, data.projects);
    if (!confirmed) {
      return false;
    }
    try {
      await api.post('/memories', memoryCommand(action, item));
    } finally {
      // A refused change means the card is out of date.
      await refresh();
    }
    return true;
  };
  /** @param {string} scope - Destination
   * @param {string} project - Selected project
   * @param {string} status - Status to show
   */
  const reveal = (scope, project, status) => {
    const next = { ...memoryFilters(), scope, project, status };
    setFilters(next);
    setRevision(value => value + 1);
    void summary.reload();
    if (JSON.stringify(query) === JSON.stringify(memoryQuery(next))) {
      void list.reload();
    }
  };
  return {
    filters,
    update: updateFilters,
    /** Restore the default view.
     * @returns {void} No value
     */
    clear: () => setFilters(memoryFilters()),
    ...data,
    change,
    editing,
    setEditing,
    history,
    setHistory,
    revision,
    reveal,
    refresh,
  };
};

/** @typedef {ReturnType<typeof useMemoryPage>} Page */

/**
 * @param {{page:Page}} props - Shared filter state
 * @returns {Markup} Memory scope choices and search controls
 */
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
    <div class="memory-choices">
      <${FilterChips}
        label="Memory scope"
        chips=${scopeOptions}
        value=${filters.scope}
        onChange=${(/** @type {string} */ scope) => update({ scope })}
      />
      <${FilterChips}
        label="Memory status"
        chips=${statusOptions}
        value=${filters.status}
        onChange=${(/** @type {string} */ status) => update({ status })}
      />
    </div>
    <${FilterBar} label="Memory filters" active=${activeFilters(filters)}>
      ${filters.scope === 'project' ? html`<${ProjectPicker} filter=${true} projects=${page.projects} value=${filters.project} onChange=${(/** @type {string} */ project) => update({ project })} />` : null}
      <${SearchField}
        label="Search"
        showIcon=${true}
        value=${filters.search}
        placeholder="Search"
        maxLength=${300}
        onChange=${(/** @type {string} */ search) => update({ search })}
      />
      <${TagInput}
        filter=${true}
        groups=${page.groups}
        scope=${filters.scope}
        project=${filters.project}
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
 * @returns {Markup} Creation and file import controls when available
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
          admin=${admin}
          personal=${personal}
          projects=${projects}
          done=${(/** @type {string} */ target, /** @type {string} */ project) => page.reveal(target, project, 'pending')}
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

/**
 * @param {{page:Page}} props - Filtered results and creation permissions
 * @returns {Markup} An empty view with actions appropriate to the missing
 * results
 */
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
  if (filtered) {
    return html`<${Card}
      ><${FilteredEmpty}
        title="No memories match these filters"
        onReset=${page.clear}
    /><//>`;
  }
  return html`<${Card} class="memory-empty">
    <${Empty} title=${html`<${Icon} name="memory" />No memories yet`}>
      <p>
        Vespiary adds relevant notes to jobs. Choose Shared for everyone,
        Projects for notes tied to a project, or Mine for personal notes.
      </p>
      <div class="row">
        <${CreateActions} page=${page} empty=${true} />
      </div>
    <//>
  <//>`;
};

/**
 * @param {{page:Page}} props - Current page
 * @returns {Markup} Memory results or their loading, empty, or hidden error
 * state
 */
const Results = ({ page }) => {
  const { list, projects, admin, personal, setEditing } = page;
  if (list.loading) {
    return html`<${SkeletonCard}
      grid="memory-list"
      count=${4}
      label="Loading memories"
    />`;
  }
  if (!list.items.length) {
    return list.error ? null : html`<${NoResults} page=${page} />`;
  }
  return html`<${MemoryList}
    key=${list.pages?.key}
    projects=${projects}
    items=${list.items}
    pages=${list.pages}
    admin=${admin}
    personal=${personal}
    edit=${setEditing}
    history=${page.setHistory}
    applyBatch=${async (
      /** @type {any[]} */ items,
      /** @type {string} */ action
    ) => {
      try {
        if (['approve', 'reject', 'merge', 'delete'].includes(action)) {
          await changeMemories(action, items);
          return;
        }
        const options = batchOptions(items.length);
        await runBatch(items, item =>
          api.post('/memories', memoryCommand(action, item), options)
        );
      } finally {
        await page.refresh();
      }
    }}
    change=${page.change}
  />`;
};

/** Browse all readable memories, checking edit permissions per row.
 * @returns {Markup} The memory registry, editor, and retrieval controls
 */
export const MemoryPage = () => {
  const page = useMemoryPage();
  const [testing, setTesting] = useState(false);
  const { editing, setEditing, list, admin, personal, projects, summary } =
    page;
  return html`<${PageHeader}
      title="Memory"
      description="Keep reference notes for future jobs."
    >
      ${admin ? html`<${IconButton} bordered icon="search" label="Test memory retrieval" aria-haspopup="dialog" onClick=${() => setTesting(true)} />` : null}
      <${CreateActions} page=${page} />
    <//>
    ${admin ? html`<${Retrieval} open=${testing} close=${() => setTesting(false)} revision=${page.revision} projects=${projects} project=${page.filters.project} create=${setEditing} />` : null}
    <div class="stack">
      <${Toolbar} page=${page} />
      <${ErrorNotice} error=${summary.error} retry=${summary.reload} />
      <${ErrorNotice} error=${list.error} retry=${list.reload} />
      ${list.anchor}
      ${list.pending !== undefined && html`<div class="row" role="status">Memories changed. The filters now match ${list.pending}. Selection uses the previous results. <button type="button" onClick=${list.reload}>Refresh memories</button></div>`}
      <${Results} page=${page} />
      ${list.footer}
    </div>
    ${
      editing
        ? html`<${Editor}
            item=${editing}
            projects=${projects}
            admin=${admin}
            personal=${personal}
            groups=${page.groups}
            suggestions=${page.tags}
            close=${() => setEditing(null)}
            refresh=${page.refresh}
            change=${page.change}
            history=${page.setHistory}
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
    ${page.history ? html`<${MemoryHistory} item=${page.history} close=${() => page.setHistory(null)} done=${page.refresh} />` : null}`;
};
