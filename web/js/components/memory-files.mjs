import { useLayoutEffect, useRef, useState } from 'preact/hooks';

import { api } from '../lib/api.mjs';
import { html } from '../lib/html.mjs';
import { ready, reconcile, requestFiles } from '../lib/memory-import.mjs';
import { href } from '../lib/router.mjs';
import { toastError } from '../lib/toast.mjs';
import { ActionButton } from './buttons/action-button.mjs';
import { countWords } from './count-label.mjs';
import { Modal, DialogActions } from './dialog.mjs';
import { SelectField } from './fields/select-field.mjs';
import { FileDropZone } from './file-drop-zone.mjs';
import { Icon } from './icons.mjs';
import { Markdown } from './markdown.mjs';
import { Badge } from './ui/badge.mjs';

/** @import { Markup } from '../types.d.ts' */
/** @import { NoteFile } from '../lib/memory-import.mjs' */
/** @import { Dispatch, StateUpdater } from 'preact/hooks' */
/** @import {Candidate, Limits} from '../lib/file-selection.mjs' */
/** @import {Project} from './project-link.mjs' */
/** @typedef {{scope:string,projectId?:string,admin:boolean, personal:boolean, projects:Project[], done:(scope:string,project:string)=>void}} Destination */
/** @import {Row} from '../lib/memory-import.mjs' */

/** Preview selected browser files before creating pending notes.
 * @param {Destination & {destination:string,status:string,importOnly?:boolean}} props - Destination and refresh
 * @returns {Markup} Markup for “Import Markdown”, or no content when hidden.
 */
export const MemoryFiles = ({
  scope,
  projectId,
  destination,
  status,
  importOnly,
  ...options
}) => {
  const [open, setOpen] = useState(false);
  return html`
    ${
      importOnly
        ? html`<button type="button" onClick=${() => setOpen(true)}>
            Import Markdown
          </button>`
        : html` <${ActionButton}
              class="icon"
              label="Import Markdown"
              title="Import Markdown"
              opensDialog=${true}
              onClick=${() => setOpen(true)}
              ><${Icon} name="upload"
            /><//>
            <${ActionButton}
              class="icon"
              label="Export Markdown"
              title=${`Export Markdown from ${destination}`}
              onClick=${() => download(scope, status, projectId)}
              ><${Icon} name="download"
            /><//>`
    }
    ${open ? html`<${ImportDialog} ...${options} scope=${scope} projectId=${projectId} cancel=${() => setOpen(false)} />` : null}
  `;
};

/** @type {Limits} */
const limits = {
  maxFiles: 500,
  maxBytes: 800000,
  maxDepth: 12,
  /**
   * @param {File} file - Browser file
   * @returns {boolean} Whether the check passes for browser file.
   */
  accept: file =>
    /\.(md|markdown|txt)$/i.test(file.name) || file.type === 'text/plain',
};

/** Preserve the previewed text across destination changes.
 * @param {Row} row - Selected file
 * @returns {Promise<Row>} Preserve the previewed text across destination changes.
 */
const readNote = async row => {
  if (row.note || !row.file || row.reason) {
    return row;
  }
  try {
    const text = await row.file.text();
    if (!text.trim() || text.includes('\0')) {
      return { ...row, reason: 'Empty or binary file' };
    }
    const name = row.file.name.replace(/\.(markdown|txt)$/i, '.md');
    return { ...row, note: { name, text } };
  } catch {
    return { ...row, reason: 'Cannot read file' };
  }
};

/**
 * @param {(rows:Row[])=>void} setRows - Publish completed requests
 * @returns {{ run: (files: Row[], target: string, id: string, { commit, only }?: { commit?: boolean; only?: Row }) => Promise<void>; progress: string; saving: boolean }} The run, progress and saving.
 */
const useRequests = setRows => {
  const [progress, setProgress] = useState('');
  const [saving, setSaving] = useState(false);
  const [controller] = useState(() => new AbortController());
  useLayoutEffect(() => () => controller.abort(), [controller]);

  /** @param {Row[]} files - Selection
   * @param {string} target - Scope
   * @param {string} id - Project
   * @param {{commit?:boolean,only?:Row}} [options] - Operation and optional retry row
   */
  const run = async (files, target, id, { commit = false, only } = {}) => {
    if (target === 'project' && !id) {
      setRows(files);
      return;
    }
    setSaving(commit);
    const next = await requestFiles(
      files,
      {
        scope: target,
        projectId: target === 'project' ? id : undefined,
        commit,
        only,
      },
      controller.signal,
      setProgress
    );
    setRows(next);
    setSaving(false);
    setProgress('');
  };
  return { run, progress, saving };
};

/**
 * @param {Row} row - Drop destination-specific results
 * @returns {{ file: File | undefined; path: string; note: NoteFile | undefined; reason: string | undefined }} The file, path, note and reason.
 */
const resetPreview = ({ file, path, note, reason }) => ({
  file,
  path,
  note,
  reason,
});

/** Validate files separately so one rejected note cannot block the rest.
 * @param {Destination & {cancel:()=>void}} props - Permissions and callbacks
 * @returns {{ scope: string; project: string; rows: Row[]; setRows: (selection: Row[]) => void; change: (target: string, id?: string) => void; add: (added: Candidate[]) => Promise<void>; retry: (failed: Row) => void; close: () => void; reading: boolean; setReading: Dispatch<StateUpdater<boolean>>; saving: boolean; busy: boolean; saved: boolean; progress: string; disabled: boolean; save: () => void }} The scope, project, rows and set rows.
 */
const useImport = ({ scope: initial, projectId, done, cancel }) => {
  const [scope, setScope] = useState(initial);
  const [project, setProject] = useState(projectId ?? '');
  const [rows, updateRows] = useState(/** @type {Row[]} */ ([]));
  /**
   * @param {Row[]} selection - Previewed files or remaining rows after removal
   * @returns {void} No return value.
   */
  const setRows = selection => updateRows(reconcile(selection));
  const [reading, setReading] = useState(false);
  const { run, progress, saving } = useRequests(setRows);
  const saved = rows.some(row => row.ids?.length);
  const imported = useRef(
    /** @type {{scope:string,project:string}|null} */ (null)
  );
  if (saved) {
    imported.current = { scope, project };
  }
  const busy = reading || !!progress;
  /** @param {string} target - Scope
   * @param {string} [id] - Project
   */
  const change = (target, id = '') => {
    setScope(target);
    setProject(id);
    void run(rows.map(resetPreview), target, id);
  };
  /** @param {Candidate[]} added - Additional selections */
  const add = async added => {
    const notes = await Promise.all(added.map(readNote));
    await run([...rows, ...notes], scope, project);
  };
  /** @param {Row} failed - Retry only this request */
  const retry = failed => {
    void run(rows, scope, project, {
      commit: !!failed.preview,
      only: failed,
    });
  };
  /** Refresh after dismissal so the empty-state launcher stays mounted. */
  const close = () => {
    cancel();
    if (imported.current) {
      done(imported.current.scope, imported.current.project);
    }
  };
  const disabled = busy || !rows.some(ready);
  return {
    scope,
    project,
    rows,
    setRows,
    change,
    add,
    retry,
    close,
    reading,
    setReading,
    saving,
    busy,
    saved,
    progress,
    disabled,
    /** Submit only validated selections. */
    save: () => {
      if (!disabled) {
        void run(rows, scope, project, { commit: true });
      }
    },
  };
};

/**
 * @param {{row:Row,state:ReturnType<typeof useImport>,label:string}} props - Server preview or result
 * @returns {Markup} Markup for the small, or no content when hidden.
 */
const NotePreview = ({ row, state, label }) => {
  const { scope, project, busy, retry } = state;
  if (!row.note) {
    return null;
  }
  return html`<div>
      ${label}
      ${/^---\r?\n[\s\S]*?^(?:---|\.\.\.)\s*$/m.test(row.note.text) && row.note.text.startsWith('---') ? ' · Frontmatter detected' : ''}
    </div>
    ${row.error ? html`<${Badge} plain tone="warn">${row.error}<//> <button type="button" class="small" disabled=${busy} onClick=${() => retry(row)}>Retry</button>` : null}
    ${row.duplicates ? html`<div>${row.duplicates} duplicate sections skipped</div>` : null}
    ${
      row.ids
        ? row.ids.map(
            (id, i) =>
              html`<div>
                <a
                  target="_blank"
                  rel="noopener"
                  href=${href(`/memory?${new URLSearchParams({ scope, project, status: 'pending', id })}`)}
                  >Review ${row.path} · ${i + 1}</a
                >
              </div>`
          )
        : row.sections?.map(
            section =>
              html`<details>
                <summary>${section.title}</summary>
                <${Markdown}
                  source=${section.body}
                  variant="compact"
                  openRouteLinksInNewTab
                />
              </details>`
          )
    }`;
};

/**
 * @param {Destination & {cancel:()=>void}} props - Destination choices
 * @returns {Markup} Markup for “Import Markdown”, or no content when hidden.
 */
const ImportDialog = props => {
  const state = useImport(props);
  const { scope, project, change, busy, saved, rows } = state;
  const options = [
    ...(props.admin
      ? [
          { value: 'shared', label: 'Shared' },
          { value: 'project', label: 'Projects' },
        ]
      : []),
    ...(props.personal ? [{ value: 'person', label: 'Mine' }] : []),
  ];
  const count = rows.reduce((sum, row) => sum + (row.ids?.length ?? 0), 0);
  const label =
    props.projects.find(p => p.id === project)?.name ??
    options.find(o => o.value === scope)?.label ??
    '';
  return html`<${Modal}
    open=${true}
    title="Import Markdown"
    onClose=${state.close}
    onSubmit=${state.save}
    busy=${state.saving}
  >
    <fieldset class="file-scope" disabled=${busy || saved}>
      <${SelectField}
        label="Scope"
        options=${options}
        value=${scope}
        onChange=${change}
      />
      ${scope === 'project' ? html`<${SelectField} label="Project" required value=${project} options=${[{ value: '', label: 'Choose a project' }, ...props.projects.map(p => ({ value: p.id, label: p.name }))]} onChange=${(/** @type {string} */ id) => change(scope, id)} />` : null}
    </fieldset>
    <${FileDropZone}
      label="Drop Markdown files or a folder here"
      accept=".md,.markdown,.txt,text/plain"
      limits=${limits}
      rows=${rows}
      onChange=${state.setRows}
      onAdd=${state.add}
      disabled=${busy}
      reading=${state.reading}
      setReading=${state.setReading}
      render=${(/** @type {Row} */ row) => html`<${NotePreview} row=${row} state=${state} label=${label} />`}
    />
    <div role="status">
      ${state.progress || (saved ? `${count} ${countWords(count, 'note')} ready for review` : '')}
    </div>
    <${DialogActions}
      label="Import for review"
      disabled=${state.disabled}
      onCancel=${state.close}
    />
  <//>`;
};
/** Download all notes with the selected scope and review state.
 * @param {string} scope - Memory scope
 * @param {string} status - Review state
 * @param {string} [projectId] - Project
 */
const download = async (scope, status, projectId) => {
  try {
    const result = await api.post('/memories', {
      action: 'export',
      format: 'markdown',
      scope,
      status,
      projectId,
    });
    const link = document.createElement('a');
    link.href = URL.createObjectURL(
      new Blob([result.markdown], { type: 'text/markdown' })
    );
    link.download = 'MEMORY.md';
    link.click();
    URL.revokeObjectURL(link.href);
  } catch (error) {
    toastError(error);
  }
};
