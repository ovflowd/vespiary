import { useLayoutEffect, useRef } from 'preact/hooks';

import {
  confirmAction,
  DialogActions,
  Modal,
} from '../../components/dialog.mjs';
import { DraftStatus } from '../../components/draft-status.mjs';
import { SelectField } from '../../components/fields/select-field.mjs';
import { TextField } from '../../components/fields/text-field.mjs';
import { MarkdownField } from '../../components/markdown-field.mjs';
import { MemoryCard } from '../../components/memory-card.mjs';
import { TagInput, mergeTags } from '../../components/tag-input.mjs';
import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { scopes } from '../../lib/memory-filters.mjs';
import { draftFields, useDraftForm } from '../../lib/use-draft-form.mjs';
import { useSubmit } from '../../lib/use-submit.mjs';
import { SavedMemory } from './saved.mjs';

/** @import { Submission, Markup } from '../../types.d.ts' */

/** @import { TagGroup } from '../../components/tag-input.mjs' */
/** @import {Project} from '../../components/project-link.mjs' */

/**
 * A suggestion as its card shows it, for the dialog that asks before it is put
 * to use. Links open beside the question instead of leaving it behind.
 *
 * @param {{item:any,projects?:Project[],children?:Markup}} props - Suggestion and what the change does, where its card does not say
 * @returns {Markup} The suggestion and the effect of the change
 */
const Suggested = ({ item, projects, children }) =>
  html`<${MemoryCard}
      item=${item}
      projects=${projects}
      openRouteLinksInNewTab=${true}
    />
    ${children ? html`<p class="muted small">${children}</p>` : null}`;

/**
 * Asks before a change that a second press or click must not make: a delete,
 * a suggestion that jobs receive from then on, and one that is discarded for
 * good. The card below moves up once one is decided.
 *
 * @param {string} action - Row operation
 * @param {any} item - Target memory
 * @param {Project[]} [projects] - Readable projects
 * @returns {Promise<boolean>} True when confirmed, or nothing to ask
 */
export const confirmChange = async (action, item, projects) => {
  const shown = { item, projects };
  if (action === 'delete') {
    return confirmAction({
      title: 'Delete memory?',
      body: 'This permanently removes the memory.',
      confirmLabel: 'Delete',
    });
  }
  if (item.status !== 'pending') {
    return true;
  }
  if (action === 'approve') {
    return confirmAction({
      title: 'Accept this suggestion?',
      body: html`<${Suggested} ...${shown}>Jobs receive it from now on.<//>`,
      confirmLabel: 'Accept',
    });
  }
  if (action === 'reject') {
    return confirmAction({
      title: 'Discard this suggestion?',
      body: html`<${Suggested} ...${shown}>This permanently removes it.<//>`,
      confirmLabel: 'Discard',
    });
  }
  if (action === 'merge') {
    return confirmAction({
      title: 'Merge this suggestion?',
      body: html`<${Suggested} ...${shown} />`,
      confirmLabel: 'Merge',
    });
  }
  return true;
};

/**
 * @param {{projects:Project[],value:string,onChange:(v:string)=>void,filter?:boolean,label?:string}} props - Visible destinations
 * @returns {Markup} The project field with a scope-appropriate empty choice
 */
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

/**
 * @param {any} item - Existing memory or creation defaults
 * @returns {ReturnType<typeof useDraftForm>} The editable memory fields and
 * draft lifecycle controls
 */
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
 * @param {{item:any,projects:Project[],suggestions:string[],groups?:TagGroup[],admin:boolean,personal:boolean,done:(scope:string,project:string)=>void,refresh:()=>Promise<void>,close:()=>void,change?:(action:string,item:any)=>Promise<boolean>,history?:(item:any)=>void}} props - Destination, permissions and the card's operations
 * @returns {{
 * scope: string;
 * setScope: (value: string) => void;
 * project: string;
 * setProject: (value: string) => void;
 * title: string;
 * setTitle: (value: string) => void;
 * body: string;
 * setBody: (value: string | ((current: string) => string)) => void;
 * tags: string[];
 * setTags: (value: string[]) => void;
 * draft: ReturnType<typeof useDraftForm>;
 * options: {value: string; label: string}[];
 * submit: Submission;
 * invalid: boolean
 * }} Memory fields, change handlers, scope choices, and submission state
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

/**
 * @param {{editor:ReturnType<typeof useEditor>,item:any,projects:Project[]}} props - Writable destinations
 * @returns {Markup} The selected scope and project or their editable controls
 */
const Destination = ({ editor, item, projects }) => {
  const { scope, setScope, project, setProject, options } = editor;
  return item.id
    ? null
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

/**
 * @param {{body:string,setBody:ReturnType<typeof useEditor>['setBody'],busy:boolean}} props - Draft text and save state
 * @returns {Markup} The editor for the body of a memory
 */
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

/**
 * @param {Parameters<typeof useEditor>[0]} props - Memory editor
 * @returns {Markup} The create or edit dialog for a memory
 */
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
  const unsaved = draft.dirty ? 'Save your changes first.' : null;
  return html`<${Modal}
    open=${true}
    size="xl"
    busy=${submit.busy}
    title=${item.id ? 'Edit memory' : 'New memory'}
    onClose=${close}
    onSubmit=${submit.onSubmit}
  >
    ${item.id ? html`<${SavedMemory} ...${props} denied=${submit.busy ? 'Saving…' : unsaved} />` : null}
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
      ${item.id ? 'The history keeps the last 20 texts you replace.' : null}
    </div>
    ${submit.error ? html`<div role="alert" class="error">${submit.error}</div>` : null}
    <${DialogActions}
      label=${submit.busy ? 'Saving…' : 'Save'}
      onCancel=${close}
      disabled=${invalid || submit.busy}
    />
  <//> `;
};

/**
 * @param {ReturnType<typeof useMemoryDraft>} draft - Latest memory fields
 * @returns {(value: string | ((current: string) => string)) => void} A setter
 * that accepts text or a function of the latest text
 */
const bodySetter =
  draft => (/** @type {string|((current:string)=>string)} */ value) =>
    draft.set('body')(
      typeof value === 'function' ? value(draft.valueOf('body')) : value
    );
