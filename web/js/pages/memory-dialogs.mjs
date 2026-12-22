import { useLayoutEffect, useRef } from 'preact/hooks';

import { DialogActions, Modal } from '../components/dialog.mjs';
import { DraftStatus } from '../components/draft-status.mjs';
import { SelectField, TextField } from '../components/fields.mjs';
import { MarkdownField } from '../components/markdown-field.mjs';
import { TagInput, mergeTags } from '../components/tag-input.mjs';
import { api } from '../lib/api.mjs';
import { useSubmit } from '../lib/hooks.mjs';
import { html } from '../lib/html.mjs';
import { scopes } from '../lib/memory-filters.mjs';
import { draftFields, useDraftForm } from '../lib/use-draft-form.mjs';

/** @import {Project} from '../components/project-link.mjs' */

/** @param {{projects:Project[],value:string,onChange:(v:string)=>void,filter?:boolean,label?:string}} props - Visible destinations */
export const ProjectPicker = ({
  projects,
  value,
  onChange,
  filter,
  label = 'Project',
}) =>
  html`<${SelectField}
    label=${label}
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
    body: item.id ? item.body : '',
    tags: item.tags ?? [],
    tagDraft: '',
  };
  const draft = useDraftForm({
    key: 'memory',
    entityId: item.id ?? JSON.stringify([item.scope, item.projectId]),
    serverValue: initial,
    fields: draftFields(initial),
  });
  // A retrieval task is unsaved input. Seed it only when opening a clean draft.
  useLayoutEffect(() => {
    if (!item.id && item.body && !draft.isDirty()) {
      draft.set('body')(item.body);
    }
  }, [item]);
  return draft;
}

/**
 * Whether the memory cannot be saved as it stands.
 *
 * @param {{scope:string,project:string,title:string,body:string}} values - Draft fields
 * @param {string} tagError - Why a pending tag is rejected, if it is
 * @returns {boolean} True when Save stays off
 */
const invalidMemory = ({ scope, project, title, body }, tagError) =>
  Boolean(tagError) ||
  !title.trim() ||
  title.length > 160 ||
  !body.trim() ||
  body.length > 8000 ||
  (scope === 'project' && !project);

/** Scope and project are fixed once the record has been created.
 * @param {{item:any,projects:Project[],suggestions:string[],groups?:import('../components/tag-input.mjs').TagGroup[],admin:boolean,personal:boolean,done:(scope:string,project:string)=>void,refresh:()=>Promise<void>,close:()=>void}} props - Destination and permissions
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
  const candidates = tagDraft.trim() ? tagDraft.split(',') : [];
  const pendingTags = mergeTags(tags, candidates);
  const options = scopes.filter(s =>
    s.value === 'person' ? personal : admin && s.value !== 'all'
  );
  const submit = useSubmit(
    async () => {
      const saved = await draft.save(
        async () => {
          await api.post('/memories', {
            action: item.id ? 'update' : 'create',
            id: item.id,
            scope,
            projectId: scope === 'project' ? project : undefined,
            title,
            body,
            tags: pendingTags.next,
          });
        },
        { reset: true, unchanged: true }
      );
      if (saved && active.current && !draft.isDirty()) {
        done(scope, project);
      } else if (saved) {
        void refresh();
      }
    },
    { savesDraft: true }
  );
  const invalid = invalidMemory(
    { scope, project, title, body },
    pendingTags.message
  );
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
    size="xl"
    busy=${submit.busy}
    title=${item.id ? 'Edit memory' : 'New memory'}
    onClose=${close}
    onSubmit=${submit.onSubmit}
  >
    <fieldset class="memory-fields" disabled=${submit.busy}>
      <div class="memory-title">
        <${Destination} editor=${editor} item=${item} projects=${projects} />
        <${TextField}
          label="Title"
          value=${title}
          onInput=${setTitle}
          required=${true}
          error=${title.length > 160 ? 'Use at most 160 characters.' : null}
        />
      </div>
      <${ReferenceField} body=${body} setBody=${setBody} busy=${submit.busy} />
      <${TagInput}
        groups=${props.groups}
        scope=${editor.scope}
        project=${editor.project}
        suggestions=${suggestions}
        values=${tags}
        onChange=${setTags}
        draftState=${[draft.values.tagDraft, draft.set('tagDraft')]}
      />
    </fieldset>
    <${DraftStatus} form=${draft} />
    <div class="small muted">
      Keep credentials out of memories. Vespiary checks for them when you save.
      ${item.id ? 'The text you replace stays in the history until you delete the memory.' : null}
    </div>
    ${submit.error ? html`<div role="alert" class="error">${submit.error}</div>` : null}
    <${DialogActions}
      label=${submit.busy ? 'Saving…' : 'Save'}
      onCancel=${close}
      disabled=${invalid || submit.busy}
    />
  <//> `;
};

/** @param {ReturnType<typeof useMemoryDraft>} draft - Latest memory fields */
const bodySetter =
  draft => (/** @type {string|((current:string)=>string)} */ value) =>
    draft.set('body')(
      typeof value === 'function' ? value(draft.valueOf('body')) : value
    );
