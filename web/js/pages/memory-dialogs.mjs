import { useLayoutEffect, useRef, useState } from 'preact/hooks';

import { DialogActions, Modal } from '../components/dialog.mjs';
import {
  appendChip,
  ChipsField,
  SelectField,
  TextField,
} from '../components/fields.mjs';
import { Markdown } from '../components/markdown.mjs';
import { MemoryList } from '../components/memory-list.mjs';
import { api } from '../lib/api.mjs';
import { useSubmit } from '../lib/hooks.mjs';
import { html } from '../lib/html.mjs';
import { scopes } from '../lib/memory-filters.mjs';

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
  const [scope, setScope] = useState(item.scope);
  const [project, setProject] = useState(item.projectId ?? '');
  const [title, setTitle] = useState(item.title ?? '');
  const [body, setBody] = useState(item.body ?? '');
  const [tags, setTags] = useState(item.tags ?? []);
  const tagDraft = useState('');
  const options = scopes.filter(s =>
    s.value === 'person' ? personal : admin && s.value !== 'all'
  );
  const submit = useSubmit(async () => {
    await api.post('/memories', {
      action: item.id ? 'update' : 'create',
      id: item.id,
      scope,
      projectId: scope === 'project' ? project : undefined,
      title,
      body,
      tags: appendChip(tags, tagDraft[0].trim()),
    });
    if (active.current) {
      done(scope, project);
    } else {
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
    setScope,
    project,
    setProject,
    title,
    setTitle,
    body,
    setBody,
    tags,
    setTags,
    tagDraft,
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

/** @param {{body:string,setBody:(body:string)=>void,busy:boolean}} props - Draft text and save state */
const ReferenceField = ({ body, setBody, busy }) => {
  const bytes = new TextEncoder().encode(body).length;
  return html`<${TextField}
      label="Reference text"
      multiline=${true}
      rows=${7}
      value=${body}
      onInput=${setBody}
      required=${true}
      hint=${`${body.length} / 8000 characters · up to ${bytes} tokens`}
      error=${body.length > 8000 ? 'Use at most 8000 characters.' : null}
    />
    <details>
      <summary>Preview Markdown</summary>
      <${Markdown}
        source=${body}
        variant="compact"
        lazy
        openRouteLinksInNewTab
        onTaskToggle=${busy ? undefined : setBody}
      />
    </details>`;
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
    tagDraft,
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
        draftState=${tagDraft}
      />
    </fieldset>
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
    <${TextField}
      label="Task description"
      multiline=${true}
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
  ${result.matches.length ? html`<${MemoryList} items=${result.matches} projects=${projects} />` : html`<p>${result.budget ? 'No memories would be added.' : 'Memory retrieval is disabled.'}</p>`}
`;
