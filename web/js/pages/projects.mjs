import { useState } from 'preact/hooks';

import { ActionMenu } from '../components/action-menu.mjs';
import { ActionButton } from '../components/buttons/action-button.mjs';
import {
  BranchCi,
  KnownChecks,
  KnownProblems,
  ProjectCi,
} from '../components/ci.mjs';
import { confirmAction, Modal } from '../components/dialog.mjs';
import { Icon } from '../components/icons.mjs';
import { ProjectLink } from '../components/project-link.mjs';
import { ActionsCell } from '../components/row-actions.mjs';
import { RowCards } from '../components/row-cards.mjs';
import { Tabs } from '../components/tabs.mjs';
import { TruncatedText } from '../components/truncated-text.mjs';
import { Card } from '../components/ui/card.mjs';
import { ACTIONS_COLUMN, SELECT_COLUMN } from '../components/ui/data-table.mjs';
import { Empty } from '../components/ui/empty.mjs';
import { ErrorNotice } from '../components/ui/error-notice.mjs';
import { Loaded } from '../components/ui/loaded.mjs';
import { PageHeader } from '../components/ui/page-header.mjs';
import { SectionHeader } from '../components/ui/section-header.mjs';
import { Time } from '../components/ui/time.mjs';
import { api } from '../lib/api.mjs';
import { DraftScope, useClearDraft } from '../lib/draft-scope.mjs';
import { html } from '../lib/html.mjs';
import { useListActions } from '../lib/list-actions.mjs';
import { isFileProject, sourceIcon } from '../lib/project-sources.mjs';
import { isAdmin } from '../lib/rights.mjs';
import { href, location, setQuery } from '../lib/router.mjs';
import { toast } from '../lib/toast.mjs';
import { useResource } from '../lib/use-resource.mjs';
import { AddButton } from './projects/add-button.mjs';
import { EditProject } from './projects/edit-project.mjs';
import { ImportProject } from './projects/import-dialog.mjs';
import { OptionsCell } from './projects/options-cell.mjs';
import {
  ProjectAccount,
  ProjectSource,
  useProjectGit,
} from './projects/project-git.mjs';
import { RemotesPanel } from './projects/remotes-panel.mjs';
import { WritesPanel } from './projects/writes-panel.mjs';

/** @import { Resource, Markup } from '../types.d.ts' */
/** @import { Project } from '../components/project-link.mjs' */

/** @import { ProjectGit } from './projects/project-git.mjs' */

const TABS = [
  { id: 'projects', label: 'Projects' },
  { id: 'remotes', label: 'File remotes' },
  { id: 'writes', label: 'Write-backs' },
];

const COLUMNS = [
  'Name',
  'Source',
  'Account',
  'Branch',
  'Options',
  { label: 'Added', class: 'wide-only' },
  ACTIONS_COLUMN,
];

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
  html`<button
      type="button"
      class="small"
      onClick=${() => onEdit(project)}
      aria-label=${`Edit ${project.name}`}
    >
      <${Icon} name="edit" />Edit
    </button>
    <${ActionMenu} label=${`More actions for ${project.name}`}>
      ${
        isFileProject(project) &&
        html`<${ActionButton}
          class="small ghost"
          label=${`Pull ${project.name} now`}
          onClick=${() => pullProject(project)}
          ><${Icon} name="download" />Pull now<//
        >`
      }
      <${ActionButton}
        class="small ghost danger"
        label=${`Remove ${project.name}`}
        opensDialog
        onClick=${() => onRemove(project)}
        ><${Icon} name="trash" />Remove<//
      >
    <//>`;

/**
 * One project in the projects table, its source's icon before its name and
 * the source's kind in words under the source.
 *
 * @param
 * {{ project: any, active:boolean,check:Markup,icon: string, git: ProjectGit, onEdit: (project: any) => void, onRemove: (project: any) => Promise<void> }}
 * props - The project, its source's icon kind, and its edit and remove
 * actions
 * @returns {Markup} The table row
 */
const ProjectRow = ({ project, active, check, icon, git, onEdit, onRemove }) =>
  html`<tr>
    ${active && html`<td class="select-cell">${check}</td>`}
    <th scope="row">
      <${ProjectLink} project=${project} icon=${icon} />
      <div class="small">
        <a
          href=${href(`/queue?project=${encodeURIComponent(project.name)}`)}
          aria-label=${`Jobs for ${project.name}`}
          >Jobs</a
        >
      </div>
    </th>
    <td class="small" data-label="Source">
      <${ProjectSource}
        project=${project}
        icon=${icon}
        remote=${git.remotes.get(project.remoteId)}
      />
    </td>
    <td class="small" data-label="Account">
      <${ProjectAccount}
        row=${git.rows.get(project.id)}
        accounts=${git.accounts}
      />
    </td>
    <td data-label="Branch">
      ${project.defaultBranch ? html`<${TruncatedText} text=${project.defaultBranch}><span>${project.defaultBranch}</span><//>` : html`<span class="muted">default</span>`}
      ${
        (project.ci?.settings.observe || project.knownChecks > 0) &&
        html`<div class="row branch-state">
          <${BranchCi}
            project=${project}
            onOpen=${() => setQuery({ ci: project.id })}
          />
          <${KnownProblems}
            project=${project}
            onOpen=${() => setQuery({ problems: project.id })}
          />
        </div>`
      }
    </td>
    <${OptionsCell} project=${project} />
    <td class="small nowrap wide-only" data-label="Added">
      <${Time} at=${project.createdAt} />
    </td>
    <${ActionsCell}>
      ${isAdmin() ? html`<${ProjectActions} project=${project} onEdit=${onEdit} onRemove=${onRemove} />` : null}
    <//>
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
 * {{ adding: boolean, editing: any, iconOf: (project: any) => string, git: ProjectGit, close: () => void, saved: () => void, patched: (project: any) => void }}
 * props - Which dialog is open and with what, each project's source icon, a
 * close handler, and what to do after a save or a project PATCH
 * @returns {Markup} The dialogs
 */
const ProjectDialogs = ({
  adding,
  editing,
  iconOf,
  git,
  close,
  saved,
  patched,
}) => {
  const clear = useClearDraft();
  /** Discards the draft and closes the dialog. */
  const cancel = () => {
    clear();
    close();
  };

  return html`<${Modal}
      open=${adding}
      title="Import project"
      onClose=${cancel}
      wide=${true}
    >
      ${adding ? html`<${ImportProject} onDone=${saved} onCancel=${cancel} />` : null}
    <//>
    <${Modal}
      open=${Boolean(editing)}
      title=${`Edit ${editing?.name ?? ''}`}
      onClose=${cancel}
      wide=${true}
    >
      ${editing ? html`<${EditProject} project=${editing} icon=${iconOf(editing)} git=${git} onPatched=${patched} onDone=${saved} onCancel=${cancel} />` : null}
    <//>`;
};

/**
 * Keeps the add and edit drafts of one target while its route is away.
 *
 * @param
 * {{ adding: boolean, editing: any, iconOf: (project: any) => string, git: ProjectGit, close: () => void, saved: () => void, patched: (project: any) => void }}
 * props - The dialogs' props
 * @returns {Markup} The dialogs inside their draft scope, or nothing
 */
const DraftedDialogs = props =>
  (props.adding || props.editing) &&
  html`<${DraftScope}
    key=${props.adding ? 'import' : props.editing.id}
    name=${props.adding ? 'import' : `edit:${props.editing.id}`}
  >
    <${ProjectDialogs} ...${props} />
  <//>`;

/**
 * Which project the edit dialog shows and how to leave the dialogs.
 *
 * @param {any[]} list - The projects shown
 * @param {() => Promise<void>} reload - Reloads the projects
 * @returns {{ target: any, setEditing: (project: any) => void, close: () => void, saved: () => void }}
 * The project being edited, a way to pick one, and the dialog handlers
 */
const useProjectDialogs = (list, reload) => {
  const [editing, setEditing] = useState(/** @type {any} */ (null));
  const target =
    editing ??
    (isAdmin() &&
      list.find(item => item.id === location.value.query.get('edit')));
  /** Closes both dialogs. */
  const close = () => {
    setQuery({ import: null, edit: null });
    setEditing(null);
  };
  /** Closes the dialogs and reloads. */
  const saved = () => {
    close();
    void reload();
  };
  return { target, setEditing, close, saved };
};

/** Refresh projects when a CI observation changes.
 * @returns {Resource<{projects: Project[]}> & {replace: (value: {projects: Project[]}) => void}}
 * The project list resource with refresh and replacement controls
 */
const useProjects = () =>
  useResource(signal => api.get('/projects', { signal }), [], {
    events: ['ci.updated'],
    intervalMs: 30000,
  });

/**
 * The projects table, its empty state and its dialogs.
 *
 * @returns {Markup} The panel
 */
const ProjectsPanel = () => {
  const projects = useProjects();
  const git = useProjectGit();
  /**
   * @param {any} project - A project
   * @returns {string} The icon key for the project's source
   */
  const iconOf = project => sourceIcon(project, git.accounts);
  // At `?import=1`, so a link from elsewhere can open it.
  const adding = isAdmin() && location.value.query.get('import') === '1';
  /** @type {any[]} */
  const all = projects.data?.projects ?? [];
  const selected = location.value.query.get('project');
  const list = all.filter(item => !selected || item.id === selected);
  const bulk = useListActions(list, [pull]);
  const { target, setEditing, close, saved } = useProjectDialogs(
    list,
    projects.reload
  );

  /** @param {any} project - The project to remove */
  const remove = async project => {
    const removed = await removeProject(project);
    if (removed) {
      await projects.reload();
    }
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
    ${selected && html`<a href=${href('/projects')}>All projects</a>`}
    <${ErrorNotice} error=${projects.error} retry=${projects.reload} />
    <${Loaded}
      empty=${!projects.loading && list.length === 0}
      fallback=${selected ? html`<${Empty} title="Project unavailable" />` : html`<${Card}><${Empty} title="No projects yet">Import a git repository, a local folder, or a folder on an SFTP server or Samba share to start queueing work.<//><//>`}
    >
      ${bulk.bar}<${RowCards}
        busy=${projects.loading}
        class="projects-table"
        card=${true}
        caption="Projects"
        columns=${[bulk.active ? SELECT_COLUMN : null, ...COLUMNS]}
      >
        ${list.map(project => html`<${ProjectRow} active=${bulk.active} check=${bulk.check(project)} project=${project} icon=${iconOf(project)} git=${git} onEdit=${setEditing} onRemove=${remove} />`)}
      <//>
    <//>
    <${CiDialogs} list=${list} />
    <${DraftedDialogs}
      adding=${adding}
      editing=${target}
      iconOf=${iconOf}
      git=${git}
      close=${close}
      saved=${saved}
      patched=${(/** @type {any} */ project) => projects.replace({ projects: all.map(item => (item.id === project.id ? project : item)) })}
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
      primary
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

/** The runs or the known problems of one project, by the page's address.
 * @param {{list:any[]}} props - Visible projects
 * @returns {Markup} The dialogs for CI runs and checks
 */
function CiDialogs({ list }) {
  const { query } = location.value;
  const runs = list.find(p => p.ci && p.id === query.get('ci'));
  const failing = list.find(p => p.id === query.get('problems'));
  return html`
    <${Modal}
      open=${Boolean(runs)}
      title=${`CI · ${runs?.name ?? ''}`}
      onClose=${() => setQuery({ ci: null })}
    >
      ${runs && html`<${ProjectCi} project=${runs} />`}
    <//>
    <${Modal}
      open=${Boolean(failing)}
      title=${`Known problems · ${failing?.name ?? ''}`}
      onClose=${() => setQuery({ problems: null })}
    >
      ${failing && html`<${KnownChecks} project=${failing} />`}
    <//>
  `;
}

const pull = {
  label: 'Pull now',
  icon: 'download',
  eligible: isFileProject,
  apply: pullProject,
};
