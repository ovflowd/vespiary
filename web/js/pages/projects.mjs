import { useState } from 'preact/hooks';

import { ActionButton } from '../components/buttons.mjs';
import { confirmAction, DialogActions, Modal } from '../components/dialog.mjs';
import { CheckField, ChipsField, TextField } from '../components/fields.mjs';
import { Icon } from '../components/icons.mjs';
import { IntegrationIcon } from '../components/integration-icon.mjs';
import { Tabs } from '../components/tabs.mjs';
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
  SectionHeader,
  Time,
} from '../components/ui.mjs';
import { api } from '../lib/api.mjs';
import { useDraft, useResource } from '../lib/hooks.mjs';
import { html } from '../lib/html.mjs';
import { isAdmin } from '../lib/rights.mjs';
import { href, location, setQuery } from '../lib/router.mjs';
import { toast } from '../lib/toast.mjs';
import { AddButton } from './projects/add-button.mjs';
import { SnapshotSummary, SyncFields } from './projects/file-settings.mjs';
import { ImportProject } from './projects/import-dialog.mjs';
import { RemotesPanel } from './projects/remotes-panel.mjs';
import {
  isFileProject,
  kindLabel,
  sourceIcon,
  syncBody,
  syncDraft,
} from './projects/sources.mjs';
import { WritesPanel } from './projects/writes-panel.mjs';

/** @import { Markup } from '../types.d.ts' */

/** The label of a project's source field, per kind. */
const SOURCE_LABELS = { git: 'Repository URL', path: 'Path' };

const TABS = [
  { id: 'projects', label: 'Projects' },
  { id: 'remotes', label: 'File remotes' },
  { id: 'writes', label: 'Write-backs' },
];

const COLUMNS = [
  'Name',
  'Source',
  'Branch',
  'Options',
  'Added',
  ACTIONS_COLUMN,
];

/**
 * Whether a project pushes its branches; a file project says where its
 * changes go instead.
 *
 * @param {{ project: any, checked: boolean, onChange: (checked: boolean) => void }}
 * props - The project, the option and its change handler
 * @returns {Markup} The option or the note
 */
const PushOption = ({ project, checked, onChange }) =>
  isFileProject(project)
    ? html`<p class="muted small">
        Changes go back to the remote only after someone approves them.
      </p>`
    : html`<${CheckField}
        label="Push job branches to the remote"
        checked=${checked}
        onChange=${onChange}
      />`;

/**
 * The default branch and setup command of a project; a file project has
 * its sync options and last snapshot instead of a branch.
 *
 * @param {{ project: any, draft: Record<string, string>, set: (key: any) => (value: string) => void }}
 * props - The project, the form's draft and its setter factory
 * @returns {Markup} The fields
 */
const BranchAndSync = ({ project, draft, set }) => {
  const file = isFileProject(project);

  return html`<div class="form-grid">
      ${
        file
          ? null
          : html`<${TextField}
              label="Default branch"
              value=${draft.defaultBranch}
              onInput=${set('defaultBranch')}
              placeholder="repository default"
            />`
      }
      <${TextField}
        label="Setup command"
        value=${draft.setupCommand}
        onInput=${set('setupCommand')}
        mono=${true}
      />
    </div>
    ${
      file
        ? html`<${SyncFields}
              draft=${/** @type {any} */ (draft)}
              set=${set}
              limits=${true}
            />
            <${SnapshotSummary} project=${project} />`
        : null
    }`;
};

/**
 * Edits the source, branch, setup command, labels and push option of a
 * project; a file project has sync options instead of a branch. Its source's
 * icon and kind head the form.
 *
 * @param
 * {{ project: any, icon: string, onDone: () => void, onCancel: () => void }}
 * props - The project, its source's icon kind, what to do after saving, and
 * the cancel handler
 * @returns {Markup} The form
 */
const EditProject = ({ project, icon, onDone, onCancel }) => {
  const file = isFileProject(project);
  const [draft, set] = useDraft({
    source: project.source,
    defaultBranch: project.defaultBranch ?? '',
    setupCommand: project.setupCommand ?? '',
    ...syncDraft(project.sync),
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
        // A file project's jobs start from its snapshot, never a branch.
        ...(file
          ? { sync: syncBody(draft) }
          : { defaultBranch: draft.defaultBranch.trim() || null }),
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
    <p class="with-icon">
      <${IntegrationIcon} kind=${icon} size="small" />
      <span class="name-and-line">
        <strong>${kindLabel(icon)}</strong>
        <span class="muted small"
          >Added <${Time} at=${project.createdAt}
        /></span>
      </span>
    </p>
    <${TextField}
      label=${SOURCE_LABELS[/** @type {'git' | 'path'} */ (project.sourceKind)] ?? 'Folder on the remote'}
      value=${draft.source}
      onInput=${set('source')}
      mono=${true}
    />
    <${BranchAndSync} project=${project} draft=${draft} set=${set} />
    <${ChipsField} label="Labels" values=${labels} onChange=${setLabels} />
    <${PushOption}
      project=${project}
      checked=${pushBranches}
      onChange=${setPushBranches}
    />
    <${FormError} message=${error} />
    <${DialogActions} onCancel=${onCancel} label="Save" />
  </form>`;
};

/**
 * An owner's actions on a project: pulling a file project's snapshot,
 * editing and removing it.
 *
 * @param
 * {{ project: any, onEdit: (project: any) => void, onRemove: (project: any) => Promise<void> }}
 * props - The project, and its edit and remove actions
 * @returns {Markup} The buttons
 */
const ProjectActions = ({ project, onEdit, onRemove }) =>
  html`<div class="row-actions">
    ${
      isFileProject(project)
        ? html`<${ActionButton}
            class="small"
            label=${`Pull ${project.name} now`}
            onClick=${() => pullProject(project)}
            ><${Icon} name="download" />Pull<//
          >`
        : null
    }
    <button
      type="button"
      class="small"
      onClick=${() => onEdit(project)}
      aria-label=${`Edit ${project.name}`}
    >
      <${Icon} name="edit" />Edit
    </button>
    <${ActionButton}
      class="small icon danger"
      label=${`Remove ${project.name}`}
      onClick=${() => onRemove(project)}
      ><${Icon} name="trash"
    /><//>
  </div>`;

/**
 * One project in the projects table, its source's icon before its name and
 * the source's kind in words under the source.
 *
 * @param
 * {{ project: any, icon: string, onEdit: (project: any) => void, onRemove: (project: any) => Promise<void> }}
 * props - The project, its source's icon kind, and its edit and remove
 * actions
 * @returns {Markup} The table row
 */
const ProjectRow = ({ project, icon, onEdit, onRemove }) =>
  html`<tr>
    <th scope="row">
      <span class="with-icon nowrap">
        <${IntegrationIcon} kind=${icon} size="small" />
        <a href=${href(`/queue?project=${encodeURIComponent(project.name)}`)}
          >${project.name}</a
        >
      </span>
    </th>
    <td class="small">
      <code>${project.source}</code>
      <div class="muted">${kindLabel(icon)}</div>
    </td>
    <td>
      ${project.defaultBranch ?? html`<span class="muted">default</span>`}
    </td>
    <td>
      <div class="row">
        ${project.pushBranches ? html`<${Badge} tone="info" plain=${true}>pushes branches<//>` : null}
        ${project.setupCommand ? html`<${Badge} plain=${true} detail=${html`<code>${project.setupCommand}</code>`}>setup command<//>` : null}
        ${project.labels.map((/** @type {string} */ label) => html`<${Badge} plain=${true}>${label}<//>`)}
      </div>
    </td>
    <td class="small">
      <${Time} at=${project.createdAt} />
    </td>
    <td class="actions-cell">
      ${isAdmin() ? html`<${ProjectActions} project=${project} onEdit=${onEdit} onRemove=${onRemove} />` : null}
    </td>
  </tr>`;

/**
 * Pulls a file project's snapshot now and says what changed.
 *
 * @param {any} project - A file project
 * @returns {Promise<void>}
 */
const pullProject = async project => {
  const { snapshot } = await api.post(
    `/projects/${encodeURIComponent(project.id)}/pull`,
    {}
  );

  toast(
    `${project.name}: ${snapshot.files} files, ${snapshot.changed ? 'new snapshot' : 'unchanged'}${snapshot.skipped.length ? `, ${snapshot.skipped.length} skipped` : ''}.`,
    'ok'
  );
};

/**
 * Removes a project after a typed confirmation.
 *
 * @param {any} project - The project
 * @returns {Promise<boolean>} False when the user backed out
 */
const removeProject = async project => {
  const ok = await confirmAction({
    title: `Remove ${project.name}?`,
    body: 'This removes the project and its clone. Jobs still running for it must finish or be cancelled first.',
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
 * {{ adding: boolean, editing: any, iconOf: (project: any) => string, close: () => void, saved: () => void }}
 * props - Which dialog is open and with what, each project's source icon, a
 * close handler, and what to do after a save
 * @returns {Markup} The dialogs
 */
const ProjectDialogs = ({ adding, editing, iconOf, close, saved }) =>
  html`<${Modal}
      open=${adding}
      title="Import a project"
      onClose=${close}
      wide=${true}
    >
      ${adding ? html`<${ImportProject} onDone=${saved} onCancel=${close} />` : null}
    <//>
    <${Modal}
      open=${Boolean(editing)}
      title=${`Edit ${editing?.name ?? ''}`}
      onClose=${close}
      wide=${true}
    >
      ${editing ? html`<${EditProject} project=${editing} icon=${iconOf(editing)} onDone=${saved} onCancel=${close} />` : null}
    <//>`;

/**
 * The projects table, its empty state and its dialogs.
 *
 * @returns {Markup} The panel
 */
const ProjectsPanel = () => {
  const projects = useResource(signal => api.get('/projects', { signal }), []);
  // Tells a git project's host apart; without them, it is plain git.
  const accounts = useResource(
    signal => api.get('/git/accounts', { signal }),
    []
  );
  /** @param {any} project - A project */
  const iconOf = project => sourceIcon(project, accounts.data?.accounts ?? []);
  // At `?import=1`, so a link from elsewhere can open it.
  const adding = isAdmin() && location.value.query.get('import') === '1';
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
    setQuery({ import: null });
    setEditing(null);
  };
  /** Closes the dialogs and reloads. */
  const saved = () => {
    close();
    void projects.reload();
  };

  return html`<div class="stack">
    ${
      isAdmin()
        ? html`<${SectionHeader}>
            <${AddButton}
              label="Import project"
              onClick=${() => setQuery({ import: '1' })}
            />
          <//>`
        : null
    }
    <${ErrorNotice} error=${projects.error} retry=${projects.reload} />
    <${Loaded}
      loading=${projects.loading}
      empty=${list.length === 0}
      fallback=${html`<${Card}><${Empty} title="No projects yet">Import a git repository, a local folder, or a folder on an SFTP server or Samba share to start queueing work.<//><//>`}
    >
      <${DataTable}
        class="card flush table-wrap"
        caption="Projects"
        columns=${COLUMNS}
      >
        ${list.map(project => html`<${ProjectRow} project=${project} icon=${iconOf(project)} onEdit=${setEditing} onRemove=${remove} />`)}
      <//>
    <//>
    <${ProjectDialogs}
      adding=${adding}
      editing=${editing}
      iconOf=${iconOf}
      close=${close}
      saved=${saved}
    />
  </div>`;
};

/**
 * The panel of a tab.
 *
 * @param {string} tab - The tab's id
 * @returns {Markup} The panel
 */
const panelOf = tab => {
  if (tab === 'remotes') {
    return html`<${RemotesPanel} />`;
  }

  return tab === 'writes'
    ? html`<${WritesPanel} />`
    : html`<${ProjectsPanel} />`;
};

/**
 * Repositories and folders the swarm works in, and the file remotes folders
 * come from.
 *
 * @returns {Markup} The page
 */
export const ProjectsPage = () => {
  const view = location.value.query.get('view') ?? '';
  const tab = TABS.some(item => item.id === view) ? view : 'projects';

  return html`<${PageHeader}
      title="Projects"
      description="Repositories and folders the swarm works in."
    />
    <${Tabs}
      label="Projects views"
      value=${tab}
      onChange=${(/** @type {string} */ next) => setQuery({ view: next === 'projects' ? null : next })}
      tabs=${TABS}
    />
    <div
      role="tabpanel"
      id=${`panel-${tab}`}
      aria-labelledby=${`tab-${tab}`}
      class="stack"
    >
      ${panelOf(tab)}
    </div>`;
};
