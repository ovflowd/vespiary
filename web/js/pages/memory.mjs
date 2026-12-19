import { useState } from 'preact/hooks';

import { confirmAction, Modal, DialogActions } from '../components/dialog.mjs';
import { ChipsField, SelectField, TextField } from '../components/fields.mjs';
import { MemoryFiles } from '../components/memory-files.mjs';
import { MemoryList } from '../components/memory-list.mjs';
import { Skeleton } from '../components/skeleton.mjs';
import { Tabs, TabPanel } from '../components/tabs.mjs';
import { PageHeader, ErrorNotice } from '../components/ui.mjs';
import { api } from '../lib/api.mjs';
import { useResource } from '../lib/hooks.mjs';
import { html } from '../lib/html.mjs';
import { location, href } from '../lib/router.mjs';
import { toastError } from '../lib/toast.mjs';

const scopes = [
  { id: 'shared', label: 'Shared' },
  { id: 'project', label: 'Project' },
  { id: 'person', label: 'Mine' },
];
const states = [
  { value: 'active', label: 'Active' },
  { value: 'pending', label: 'Pending review' },
  { value: 'archived', label: 'Archived' },
];
const limit = 18;

/** Edit a single record.
 * @param {{item:any,save:(fields:any)=>Promise<void>,close:()=>void}} props - Editor state
 */
const Editor = ({ item, save, close }) => {
  const [title, setTitle] = useState(item.title ?? '');
  const [body, setBody] = useState(item.body ?? '');
  const [tags, setTags] = useState(item.tags ?? []);
  return html`<${Modal}
    open=${true}
    title=${item.id ? 'Edit memory' : 'New memory'}
    onClose=${close}
    onSubmit=${() => save({ title, body, tags })}
  >
    <${TextField}
      label="Title"
      value=${title}
      onInput=${setTitle}
      required=${true} />
    <${TextField}
      label="Reference text"
      multiline=${true}
      rows=${7}
      value=${body}
      onInput=${setBody}
      required=${true} />
    <${ChipsField} label="Tags" values=${tags} onChange=${setTags} />
    <${DialogActions}
      label="Save"
      onCancel=${close}
      disabled=${!title.trim() || !body.trim()}
  /><//> `;
};

/** Confirm permanent removal before submitting the command. */
const confirmDeletion = () =>
  confirmAction({
    title: 'Delete memory?',
    body: 'This permanently removes the memory.',
    confirmLabel: 'Delete',
  });

/** Scope and filters reset the page cursor. */
export const MemoryPage = () => {
  const page = useMemoryPage();
  const {
    scope,
    projectId,
    list,
    editable,
    editing,
    setEditing,
    offset,
    setOffset,
  } = page;
  /** Refresh after a successful change.
   * @param {string} action - Command
   * @param {any} item - Target
   * @param {any} [fields] - Editor values
   */
  const change = async (action, item, fields) => {
    try {
      if (action === 'delete') {
        const confirmed = await confirmDeletion();
        if (!confirmed) {
          return;
        }
      }
      await api.post('/memories', {
        action,
        id: item.id,
        scope,
        projectId,
        pinned: action === 'pin' ? !item.pinned : undefined,
        ...fields,
      });
      setEditing(null);
      setOffset(0);
      await list.reload();
    } catch (error) {
      toastError(error);
    }
  };
  return html`<${PageHeader}
      title="Memory"
      description="Reference notes for future jobs. Keep credentials out."
    >
      ${editable ? html`<button type="button" class="primary" disabled=${scope === 'project' && !projectId} onClick=${() => setEditing({})}>New memory</button>` : null}<//
    >
    <${Tabs}
      label="Memory scope"
      tabs=${scopes}
      value=${scope}
      onChange=${page.filter(page.setScope)}
    />
    <${TabPanel} id=${scope}
      ><div class="stack">
        <${Filters} page=${page} />
        <${Files} page=${page} />
        <${ErrorNotice} error=${list.error} retry=${list.reload} />
        ${list.loading ? html`<${Skeleton} />` : html`<${MemoryList} projects=${page.projects.data?.projects} items=${list.data?.items ?? []} editable=${editable} edit=${setEditing} change=${change} />`}
        ${list.data && (offset || list.data.total > limit) ? html`<div class="actions"><button type="button" disabled=${!offset} onClick=${() => setOffset(offset - limit)}>Previous</button>Page ${1 + offset / limit}<button type="button" disabled=${offset + limit >= list.data.total} onClick=${() => setOffset(offset + limit)}>Next</button></div>` : null}
      </div><//
    >
    ${editing ? html`<${Editor} item=${editing} close=${() => setEditing(null)} save=${(/** @type {any} */ fields) => change(editing.id ? 'update' : 'create', editing, fields)} />` : null}`;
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

/** Load a page only from the current authenticated session. */
const useMemoryPage = () => {
  const query = location.value.query;
  const [scope, setScope] = useState(query.get('scope') ?? 'shared');
  const [status, setStatus] = useState(query.get('status') ?? 'active');
  const [project, setProject] = useState(query.get('project') ?? '');
  const [search, setSearch] = useState('');
  const [tags, setTags] = useState(/** @type {string[]} */ ([]));
  const [offset, setOffset] = useState(0);
  const [editing, setEditing] = useState(/** @type {any} */ (null));
  const [id, setId] = useState(query.get('id'));
  const projectId = scope === 'project' && project ? project : undefined;
  const list = useResource(
    signal =>
      api.post(
        '/memories',
        {
          action: 'list',
          scope,
          status,
          search,
          tags,
          id: id ?? undefined,
          projectId,
          offset,
          limit,
        },
        { signal }
      ),
    [scope, status, search, tags, id, projectId, offset]
  );
  const editable = scope === 'person' ? list.data?.personal : list.data?.admin;
  /** Start a new filtered result set.
   * @template T
   * @param {(value:T)=>void} set - Filter setter
   */
  const filter = set => (/** @type {T} */ value) => {
    set(value);
    setOffset(0);
    setId(null);
  };
  return {
    scope,
    setScope,
    status,
    setStatus,
    projects: useResource(signal => api.get('/projects', { signal }), []),
    project,
    setProject,
    search,
    setSearch,
    tags,
    setTags,
    offset,
    setOffset,
    filter,
    editing,
    setEditing,
    id,
    setId,
    projectId,
    list,
    editable,
  };
};

/** Filter the visible scope.
 * @param {{page:ReturnType<typeof useMemoryPage>}} props - Page state
 */
const Filters = ({ page }) => {
  const {
    scope,
    projects,
    project,
    setProject,
    status,
    setStatus,
    search,
    setSearch,
    tags,
    setTags,
    id,
    setId,
    filter,
  } = page;
  return html`<div class="actions">
    ${scope === 'project' ? html`<${SelectField} label="Project" value=${project} onChange=${filter(setProject)} options=${[{ value: '', label: 'All projects' }, ...(projects.data?.projects ?? []).map((/** @type {any} */ p) => ({ value: p.id, label: p.name }))]} />` : null}
    <${SelectField}
      label="Status"
      value=${status}
      options=${states}
      onChange=${filter(setStatus)}
    />
    <${TextField} label="Search" value=${search} onInput=${filter(setSearch)} />
    <${ChipsField} label="Tags" values=${tags} onChange=${filter(setTags)} />
    ${id ? html`<button type="button" onClick=${() => setId(null)}>Show all</button>` : null}
  </div> `;
};

/** Bind file actions to a single writable destination.
 * @param {{page:ReturnType<typeof useMemoryPage>}} props - Page state
 */
const Files = ({ page }) => {
  const { editable, scope, projectId, list } = page;
  return html`
    ${
      editable && (scope !== 'project' || projectId)
        ? html`<${MemoryFiles}
            key=${projectId ?? scope}
            scope=${scope}
            projectId=${projectId}
            status=${page.status}
            done=${() => {
              page.filter(page.setStatus)('pending');
              void list.reload();
            }}
          />`
        : null
    }
  `;
};
