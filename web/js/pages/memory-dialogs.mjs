import { useLayoutEffect, useRef, useState } from 'preact/hooks';

import { DialogActions, Modal } from '../components/dialog.mjs';
import { DraftStatus } from '../components/draft-status.mjs';
import { ChipsField, SelectField, TextField } from '../components/fields.mjs';
import { MarkdownField } from '../components/markdown-field.mjs';
import { MemoryList } from '../components/memory-list.mjs';
import { api } from '../lib/api.mjs';
import { useSubmit } from '../lib/hooks.mjs';
import { html } from '../lib/html.mjs';
import { scopes } from '../lib/memory-filters.mjs';
import { draftFields, useDraftForm } from '../lib/use-draft-form.mjs';

/** @import {Project} from '../components/project-link.mjs' */

/** @param {{projects:Project[],value:string,onChange:(v:string)=>void,filter?:boolean}} props - Visible destinations */
export const ProjectPicker = ({ projects, value, onChange, filter }) =>
  html`<${SelectField}
    label="Project"
    required=${!filter}
    value=${value}
    onChange=${onChange}
    options=${[
      { value: '', label: filter ? 'All projects' : 'Choose a project' },
      ...projects.map(p => ({ value: p.id, label: p.name })),
    ]}
  />`;

/** @param {any} item - Existing memory or creation defaults */
function useMemoryDraft(item) {
  const initial = {
    scope: item.scope,
    project: item.projectId ?? '',
    title: item.title ?? '',
    body: item.body ?? '',
    tags: item.tags ?? [],
    tagDraft: '',
  };
  return useDraftForm({
    key: 'memory',
    entityId: item.id ?? JSON.stringify([item.scope, item.projectId]),
    serverValue: initial,
    fields: draftFields(initial),
  });
}

/** Scope and project are fixed once the record has been created.
 * @param {{item:any,projects:Project[],suggestions:string[],admin:boolean,personal:boolean,done:(scope:string,project:string)=>void,refresh:()=>Promise<void>,close:()=>void}} props - Destination and permissions
 */
const useEditor = ({ item, admin, personal, done, refresh }) => {
  const active = useRef(true);
  useLayoutEffect(
    () => () => {
      active.current = false;
    },
    []
  );
  const draft = useMemoryDraft(item);
  const { scope, project, title, body, tags, tagDraft } = draft.values;
  const options = scopes.filter(s =>
    s.value === 'person' ? personal : admin && s.value !== 'all'
  );
  const submit = useSubmit(async () => {
    const tag = tagDraft.trim();
    const saved = await draft.save(
      async () => {
        await api.post('/memories', {
          action: item.id ? 'update' : 'create',
          id: item.id,
          scope,
          projectId: scope === 'project' ? project : undefined,
          title,
          body,
          tags: tag && !tags.includes(tag) ? [...tags, tag] : tags,
        });
      },
      { reset: true, unchanged: true }
    );
    if (saved && active.current && !draft.isDirty()) {
      done(scope, project);
    } else if (saved) {
      void refresh();
    }
  });
  const invalid =
    !title.trim() ||
    title.length > 160 ||
    !body.trim() ||
    body.length > 8000 ||
    (scope === 'project' && !project);
  return {
    scope,
    setScope: draft.set('scope'),
    project,
    setProject: draft.set('project'),
    title,
    setTitle: draft.set('title'),
    body,
    setBody: bodySetter(draft),
    tags,
    setTags: draft.set('tags'),
    draft,
    options,
    submit,
    invalid,
  };
};

/** @param {{editor:ReturnType<typeof useEditor>,item:any,projects:Project[]}} props - Writable destinations */
const Destination = ({ editor, item, projects }) => {
  const { scope, setScope, project, setProject, options } = editor;
  return item.id
    ? html`<div class="row">
        Scope
        <strong
          >${item.projectName ?? options.find(s => s.value === scope)?.label}</strong
        >
      </div>`
    : html`
        <${SelectField}
          label="Scope"
          value=${scope}
          options=${options}
          onChange=${setScope}
        />
        ${scope === 'project' ? html`<${ProjectPicker} projects=${projects} value=${project} onChange=${setProject} />` : null}
      `;
};

/** @param {{body:string,setBody:ReturnType<typeof useEditor>['setBody'],busy:boolean}} props - Draft text and save state */
const ReferenceField = ({ body, setBody, busy }) => {
  return html`<${MarkdownField}
    label="Reference text"
    rows=${7}
    value=${body}
    onInput=${setBody}
    required
    compact
    softBreaks
    limit=${8000}
    onTaskToggle=${busy ? undefined : setBody}
    error=${body.length > 8000 ? 'Use at most 8000 characters.' : null}
  />`;
};

/** @param {Parameters<typeof useEditor>[0]} props - Memory editor */
export const Editor = props => {
  const { projects, close, item, suggestions } = props;
  const editor = useEditor(props);
  const {
    title,
    setTitle,
    body,
    setBody,
    tags,
    setTags,
    draft,
    submit,
    invalid,
  } = editor;
  return html`<${Modal}
    open=${true}
    title=${item.id ? 'Edit memory' : 'New memory'}
    onClose=${close}
    onSubmit=${submit.onSubmit}
  >
    <fieldset class="memory-fields" disabled=${submit.busy}>
      <${Destination} editor=${editor} item=${item} projects=${projects} />
      <${TextField}
        label="Title"
        value=${title}
        onInput=${setTitle}
        required=${true}
        error=${title.length > 160 ? 'Use at most 160 characters.' : null}
      />
      <${ReferenceField} body=${body} setBody=${setBody} busy=${submit.busy} />
      <${ChipsField}
        label="Tags"
        compact=${true}
        suggestions=${suggestions}
        values=${tags}
        onChange=${setTags}
        draftState=${[draft.values.tagDraft, draft.set('tagDraft')]}
      />
    </fieldset>
    <${DraftStatus} form=${draft} />
    <div class="small muted">
      Keep credentials out of memories. Vespiary checks for them when you save.
    </div>
    ${submit.error ? html`<div role="alert" class="error">${submit.error}</div>` : null}
    <${DialogActions}
      label=${submit.busy ? 'Saving…' : 'Save'}
      onCancel=${close}
      disabled=${invalid || submit.busy}
    />
  <//> `;
};

/** Preview a hypothetical job without keeping results after a task change.
 * @param {{projects:Project[],project:string,close:()=>void}} props - Initial project and dialog controls
 */
export const Retrieval = ({ projects, project, close }) => {
  const [projectId, setProject] = useState(project || projects.at(0)?.id || '');
  const [body, setBody] = useState('');
  const [result, setResult] = useState(/** @type {any} */ (null));
  const submit = useSubmit(async () => {
    const data = await api.post('/memories', {
      action: 'retrieve',
      projectId,
      body,
    });
    setResult({ ...data, body, projectId });
  });
  const valid = projectId && body.trim() && body.length <= 8000;
  const current = result?.body === body && result.projectId === projectId;
  return html`<${Modal}
    open=${true}
    wide=${true}
    title="Preview retrieval"
    onClose=${close}
    onSubmit=${submit.onSubmit}
  >
    <p class="muted">
      See what jobs you request would receive from shared, project and personal
      memories.
    </p>
    <${ProjectPicker}
      projects=${projects}
      value=${projectId}
      onChange=${setProject}
    />
    ${!projects.length ? html`<p>Add a project to preview job context.</p>` : null}
    <${MarkdownField}
      label="Task description"
      rows=${3}
      value=${body}
      onInput=${setBody}
      required=${true}
      error=${body.length > 8000 ? 'Use at most 8000 characters.' : null}
    />
    <${DialogActions}
      label="Preview"
      onCancel=${close}
      disabled=${submit.busy || !valid}
    />
    ${submit.error ? html`<div role="alert" class="error">${submit.error}</div>` : null}
    ${current && !submit.error ? html`<${Matches} result=${result} projects=${projects} />` : null}
  <//> `;
};

/** @param {{result:any,projects:Project[]}} props - Ranked context and cost */
const Matches = ({ result, projects }) => html`
  <strong role="status"
    >What jobs see · ${result.tokens} / ${result.budget} tokens (upper
    bound)</strong
  >
  ${result.matches.length ? html`<${MemoryList} items=${result.matches} projects=${projects} openRouteLinksInNewTab />` : html`<p>${result.budget ? 'No memories would be added.' : 'Memory retrieval is disabled.'}</p>`}
`;

/** @param {ReturnType<typeof useMemoryDraft>} draft - Latest memory fields */
const bodySetter =
  draft => (/** @type {string|((current:string)=>string)} */ value) =>
    draft.set('body')(
      typeof value === 'function' ? value(draft.valueOf('body')) : value
    );
