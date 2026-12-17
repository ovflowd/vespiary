import { useState } from 'preact/hooks';

import { ActionButton } from '../components/buttons.mjs';
import { confirmAction, DialogActions, Modal } from '../components/dialog.mjs';
import { CheckField, ChipsField, TextField } from '../components/fields.mjs';
import { ProjectForm } from '../components/forms/project-form.mjs';
import { Icon } from '../components/icons.mjs';
import {
  ACTIONS_COLUMN,
  Badge,
  Card,
  DataTable,
  Empty,
  ErrorNotice,
  FormError,
  Loaded,
  PageHeader,
  Time,
} from '../components/ui.mjs';
import { api } from '../lib/api.mjs';
import { useDraft, useResource } from '../lib/hooks.mjs';
import { html } from '../lib/html.mjs';
import { href } from '../lib/router.mjs';
import { toast } from '../lib/toast.mjs';

/** @import { Markup } from '../types.d.ts' */

const COLUMNS = [
  'Name',
  'Source',
  'Branch',
  'Options',
  'Added',
  ACTIONS_COLUMN,
];

/**
 * Edits the source, branch, setup command, labels and push option of a project.
 *
 * @param {{ project: any, onDone: () => void, onCancel: () => void }} props
 * - The project, what to do after saving, and the cancel handler
 * @returns {Markup} The form
 */
const EditProject = ({ project, onDone, onCancel }) => {
  const [draft, set] = useDraft({
    source: project.source,
    defaultBranch: project.defaultBranch ?? '',
    setupCommand: project.setupCommand ?? '',
  });
  const [pushBranches, setPushBranches] = useState(project.pushBranches);
  const [labels, setLabels] = useState(
    /** @type {string[]} */ (project.labels)
  );
  const [error, setError] = useState(/** @type {string | null} */ (null));

  /** @param {SubmitEvent} event - The form's submit */
  const submit = async event => {
    event.preventDefault();
    setError(null);

    try {
      await api.patch(`/projects/${encodeURIComponent(project.id)}`, {
        source: draft.source.trim(),
        defaultBranch: draft.defaultBranch.trim() || null,
        setupCommand: draft.setupCommand.trim() || null,
        pushBranches,
        labels,
      });
      toast('Project saved.', 'ok');
      onDone();
    } catch (caught) {
      setError(/** @type {Error} */ (caught).message);
    }
  };

  return html`<form class="form" onSubmit=${submit}>
    <${TextField}
      label=${project.sourceKind === 'git' ? 'Repository URL' : 'Path'}
      value=${draft.source}
      onInput=${set('source')}
      mono=${true}
    />
    <div class="form-grid">
      <${TextField}
        label="Default branch"
        value=${draft.defaultBranch}
        onInput=${set('defaultBranch')}
        placeholder="repository default"
      />
      <${TextField}
        label="Setup command"
        value=${draft.setupCommand}
        onInput=${set('setupCommand')}
        mono=${true}
      />
    </div>
    <${ChipsField} label="Labels" values=${labels} onChange=${setLabels} />
    <${CheckField}
      label="Push job branches to the remote"
      checked=${pushBranches}
      onChange=${setPushBranches}
    />
    <${FormError} message=${error} />
    <${DialogActions} onCancel=${onCancel} label="Save" />
  </form>`;
};

/**
 * One project in the projects table.
 *
 * @param
 * {{ project: any, onEdit: (project: any) => void, onRemove: (project: any) => Promise<void> }}
 * props - The project and its edit and remove actions
 * @returns {Markup} The table row
 */
const ProjectRow = ({ project, onEdit, onRemove }) =>
  html`<tr>
    <th scope="row">
      <a href=${href(`/queue?project=${encodeURIComponent(project.name)}`)}
        >${project.name}</a
      >
    </th>
    <td class="small">
      <code>${project.source}</code>
      <div class="muted">
        ${project.sourceKind === 'git' ? 'git' : 'local folder'}
      </div>
    </td>
    <td>
      ${project.defaultBranch ?? html`<span class="muted">default</span>`}
    </td>
    <td>
      <div class="row">
        ${project.pushBranches ? html`<${Badge} tone="info" plain=${true}>pushes branches<//>` : null}
        ${project.setupCommand ? html`<${Badge} plain=${true} title=${project.setupCommand}>setup command<//>` : null}
        ${project.labels.map((/** @type {string} */ label) => html`<${Badge} plain=${true}>${label}<//>`)}
      </div>
    </td>
    <td class="small">
      <${Time} at=${project.createdAt} />
    </td>
    <td class="actions-cell">
      <div class="row-actions">
        <button
          type="button"
          class="small"
          onClick=${() => onEdit(project)}
          aria-label=${`Edit ${project.name}`}
        >
          Edit
        </button>
        <${ActionButton}
          class="small icon danger"
          label=${`Remove ${project.name}`}
          onClick=${() => onRemove(project)}
          ><${Icon} name="trash"
        /><//>
      </div>
    </td>
  </tr>`;

/**
 * Removes a project after a typed confirmation.
 *
 * @param {any} project - The project
 * @returns {Promise<boolean>} False when the user backed out
 */
const removeProject = async project => {
  const ok = await confirmAction({
    title: `Remove ${project.name}?`,
    body: 'Vespiary forgets the project and its clone. Jobs still running for it must finish or be cancelled first.',
    confirmLabel: 'Remove project',
    danger: true,
    typed: project.name,
  });
  if (ok) {
    await api.del(`/projects/${encodeURIComponent(project.id)}`);
    toast(`${project.name} removed.`, 'ok');
  }

  return ok;
};

/**
 * The add and edit dialogs of the projects page.
 *
 * @param
 * {{ adding: boolean, editing: any, close: () => void, saved: () => void }}
 * props - Which dialog is open and with what, a close handler, and what to do
 * after a save
 * @returns {Markup} The dialogs
 */
const ProjectDialogs = ({ adding, editing, close, saved }) =>
  html`<${Modal}
      open=${adding}
      title="Add a project"
      onClose=${close}
      wide=${true}
    >
      ${adding ? html`<${ProjectForm} onDone=${saved} onCancel=${close} />` : null}
    <//>
    <${Modal}
      open=${Boolean(editing)}
      title=${`Edit ${editing?.name ?? ''}`}
      onClose=${close}
      wide=${true}
    >
      ${editing ? html`<${EditProject} project=${editing} onDone=${saved} onCancel=${close} />` : null}
    <//>`;

/**
 * Repositories and folders the swarm works in.
 *
 * @returns {Markup} The page
 */
export const ProjectsPage = () => {
  const projects = useResource(signal => api.get('/projects', { signal }), []);
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState(/** @type {any} */ (null));
  /** @type {any[]} */
  const list = projects.data?.projects ?? [];

  /** @param {any} project - The project to remove */
  const remove = async project => {
    const removed = await removeProject(project);
    if (removed) {
      await projects.reload();
    }
  };
  /** Closes both dialogs. */
  const close = () => {
    setAdding(false);
    setEditing(null);
  };
  /** Closes the dialogs and reloads. */
  const saved = () => {
    close();
    void projects.reload();
  };

  return html`<${PageHeader}
      title="Projects"
      description="Repositories and folders the swarm works in."
    >
      <button type="button" class="primary" onClick=${() => setAdding(true)}>
        <${Icon} name="plus" />Add project
      </button>
    <//>
    <${ErrorNotice} error=${projects.error} retry=${projects.reload} />
    <${Loaded}
      loading=${projects.loading}
      empty=${list.length === 0}
      fallback=${html`<${Card}><${Empty} title="No projects yet">Add a git repository or a local folder to start queueing work.<//><//>`}
    >
      <${DataTable}
        class="card flush table-wrap"
        caption="Projects"
        columns=${COLUMNS}
      >
        ${list.map(project => html`<${ProjectRow} project=${project} onEdit=${setEditing} onRemove=${remove} />`)}
      <//>
    <//>
    <${ProjectDialogs}
      adding=${adding}
      editing=${editing}
      close=${close}
      saved=${saved}
    />`;
};
