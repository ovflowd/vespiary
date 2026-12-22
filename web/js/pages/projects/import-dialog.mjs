import { useProjectSubmit } from '../../components/dialog.mjs';
import { ChipsField, TextField } from '../../components/fields.mjs';
import { FormFooter } from '../../components/forms/form-footer.mjs';
import { ProjectForm } from '../../components/forms/project-form.mjs';
import { SubmitForm } from '../../components/forms/submit-form.mjs';
import { Icon } from '../../components/icons.mjs';
import { IntegrationIcon } from '../../components/integration-icon.mjs';
import { SkeletonRow } from '../../components/skeleton.mjs';
import { Empty, ErrorNotice, Loaded } from '../../components/ui.mjs';
import { api } from '../../lib/api.mjs';
import {
  DraftScope,
  useClearDraft,
  useDraftValue,
  useDiscardDraft,
} from '../../lib/draft-scope.mjs';
import { useDraft, useResource } from '../../lib/hooks.mjs';
import { html } from '../../lib/html.mjs';
import { toast } from '../../lib/toast.mjs';
import { SyncFields } from './file-settings.mjs';
import { GitFlow } from './git-import.mjs';
import { ImportSearch } from './import-search.mjs';
import { ALL } from './import-sources.mjs';
import { AccountField, accountOnHost } from './project-git.mjs';
import {
  childPath,
  fileProjectBody,
  kindLabel,
  parentPath,
  projectNameFrom,
} from './sources.mjs';
import { useImportSources } from './use-listings.mjs';

/** @import { Markup } from '../../types.d.ts' */
/** @import { SourceEntry } from './import-sources.mjs' */

/**
 * Back, where the browsing is (the remote's icon, its name and the folder),
 * and Up below the root.
 *
 * @param {{ remote: any, path: string, onBack: () => void, onUp: () => void }}
 * props - The remote, the folder, going back to the search and going up
 * @returns {Markup} The bar
 */
const FolderBar = ({ remote, path, onBack, onUp }) =>
  html`<div class="row control-row">
    <button type="button" class="small" onClick=${onBack}>
      <${Icon} name="back" />Back
    </button>
    <span class="with-icon">
      <${IntegrationIcon} kind=${remote.kind} size="small" />
      <code>${remote.name}:${path || '.'}</code>
    </span>
    ${path ? html`<button type="button" class="small" onClick=${onUp}><${Icon} name="up" />Up</button>` : null}
  </div>`;

/**
 * Step 2: browse a remote's folders and pick one.
 *
 * @param {{ remote: any, onPick: (path: string) => void, onBack: () => void }}
 * props - The remote, what picking a folder does, and going back
 * @returns {Markup} The step
 */
const BrowseRemote = ({ remote, onPick, onBack }) => {
  const [path, setPath] = useDraftValue('folder', '');
  const listing = useResource(
    signal =>
      api.get(
        `/sources/remotes/${encodeURIComponent(remote.id)}/browse?path=${encodeURIComponent(path)}`,
        { signal }
      ),
    [remote.id, path]
  );
  /** @type {any[]} */
  const entries = listing.data?.entries ?? [];

  return html`<div class="stack">
    <${FolderBar}
      remote=${remote}
      path=${path}
      onBack=${onBack}
      onUp=${() => setPath(parentPath(path))}
    />
    <${ErrorNotice} error=${listing.error} retry=${listing.reload} />
    <${Loaded}
      loading=${listing.loading}
      skeleton=${html`<${SkeletonRow} />`}
      empty=${entries.length === 0}
      fallback=${html`<${Empty} title="Empty folder" />`}
    >
      <ul class="choice-list">
        ${entries.map(entry =>
          entry.type === 'dir'
            ? html`<li>
                <button
                  type="button"
                  class="choice"
                  onClick=${() => setPath(childPath(path, entry.name))}
                >
                  <span class="with-icon"
                    ><${Icon} name="projects" />${entry.name}/</span
                  >
                </button>
              </li>`
            : html`<li class="muted small">
                ${entry.name}${entry.type === 'link' ? ' (link, not copied)' : ''}
              </li>`
        )}
      </ul>
    <//>
    <div class="row">
      <button type="button" class="primary" onClick=${() => onPick(path)}>
        Use ${path || 'the root'}
      </button>
    </div>
  </div>`;
};

/**
 * @param {any} remote - The selected remote
 * @param {string} path - The selected folder
 */
const fileProjectDraft = (remote, path) => ({
  name: projectNameFrom(path || remote.name),
  setupCommand: '',
  exclude: '',
  maxAgeMin: '',
  maxBytes: '',
  maxFiles: '',
  timeoutSec: '',
  labels: /** @type {string[]} */ ([...remote.labels]),
});

/**
 * Step 3: name, setup, labels and sync options, then create.
 *
 * @param {{ remote: any, path: string, onDone: (project: any) => void, onBack: () => void }}
 * props - The remote, the folder, what to do once created, and going back
 * @returns {Markup} The step
 */
const FileSettings = ({ remote, path, onDone, onBack }) => {
  const [draft, set] = useDraft(fileProjectDraft(remote, path), 'project');
  const cancel = useDiscardDraft(onBack);
  const form = useProjectSubmit(
    () => api.post('/projects', fileProjectBody(remote, { ...draft, path })),
    project => {
      toast(`Project ${project.name} imported.`, 'ok');
      onDone(project);
    }
  );

  return html`<${SubmitForm} submission=${form}>
    <p class="with-icon muted small">
      <${IntegrationIcon} kind=${remote.kind} size="small" />
      <span
        >From
        <code>${remote.name}:${path || '.'}</code>
        (${kindLabel(remote.kind)})</span
      >
    </p>
    <div class="form-grid">
      <${TextField}
        label="Name"
        value=${draft.name}
        onInput=${(/** @type {string} */ value) => set('name')(value.toLowerCase())}
        required=${true}
        error=${form.errors.name}
      />
      <${TextField}
        label="Setup command"
        value=${draft.setupCommand}
        onInput=${set('setupCommand')}
        mono=${true}
        error=${form.errors.setupCommand}
      />
    </div>
    <${SyncFields} draft=${draft} set=${set} />
    <${ChipsField}
      label="Labels"
      draftState=${form.labelDraft}
      values=${draft.labels}
      onChange=${set('labels')}
    />
    <${FormFooter}
      ...${form}
      label="Import project"
      onCancel=${cancel}
      cancelLabel="Back"
    />
  <//>`;
};

/**
 * A file remote's part of the import: browse to a folder, then its settings.
 *
 * @param {{ remote: any, onDone: (project: any) => void, onBack: () => void }}
 * props - The remote, what to do once created, and going back to the search
 * @returns {Markup} The current step
 */
const RemoteFlow = ({ remote, onDone, onBack }) => {
  const clear = useClearDraft();
  const [path, setPath] = useDraftValue(
    'path',
    /** @type {string | null} */ (null)
  );

  return path === null
    ? html`<${BrowseRemote}
        remote=${remote}
        onPick=${setPath}
        onBack=${() => {
          clear();
          onBack();
        }}
      />`
    : html`<${FileSettings}
        remote=${remote}
        path=${path}
        onDone=${onDone}
        onBack=${() => setPath(null)}
      />`;
};

/**
 * The plain form, for a Git URL or local folder typed by hand, with the Git
 * account a repository uses.
 *
 * @param {{ onDone: (project: any) => void, onCancel: () => void }} props
 * - Called with the new project, and going back to the search
 * @returns {Markup} The form
 */
const ManualImport = ({ onDone, onCancel }) => {
  const cancel = useDiscardDraft(onCancel);
  const accounts = useResource(
    signal => api.get('/git/accounts', { signal }),
    []
  );
  return html`<${ProjectWithAccount}
    accounts=${accounts.data?.accounts ?? []}
    onDone=${onDone}
    onCancel=${cancel}
  />`;
};

/**
 * Keeps the credential used to check push access as the project's mapping.
 *
 * @param {{ accounts: any[], onDone: (project: any) => void, onCancel?: () => void }} props - Host accounts and form actions
 * @returns {Markup} The project form
 */
export const ProjectWithAccount = ({ accounts: list, onDone, onCancel }) => {
  const [account, setAccount] = useDraftValue('account', '');
  return html`<${ProjectForm}
    onDone=${onDone}
    onCancel=${onCancel}
    accountFor=${(/** @type {string} */ source) => accountOnHost(source, list, account)}
    gitFields=${(/** @type {string | null} */ source) =>
      html`<${AccountField}
        source=${source}
        accounts=${list}
        value=${account}
        onChange=${setAccount}
      />`}
  />`;
};

/**
 * The Import project flow, as hosted platforms do it: search the
 * repositories of every Git account and the file remotes in one list, pick
 * one, then its branch or folder and settings, and create. Back from there
 * returns to the search as it was. A Git URL or local folder typed by hand
 * falls back to the plain form.
 *
 * @param {{ onDone: (project: any) => void, onCancel: () => void }} props
 * - Called with the new project, and the cancel handler
 * @returns {Markup} The current step
 */
export const ImportProject = ({ onDone, onCancel }) => {
  const [query, setQuery] = useDraftValue('query', '');
  const [chip, setChip] = useDraftValue('chip', ALL);
  const [picked, setPicked] = useDraftValue(
    'picked',
    /** @type {SourceEntry | null} */ (null)
  );
  const [manual, setManual] = useDraftValue('manual', false);
  const sources = useImportSources(query);
  /** Back to the search, as it was. */
  const back = () => setPicked(null);

  if (manual) {
    return html`<${DraftScope} name="manualForm" part=${true}
      ><${ManualImport} onDone=${onDone} onCancel=${() => setManual(false)}
    /><//>`;
  }

  if (picked?.type === 'remote') {
    return html`<${DraftScope} name="remoteFlow" part=${true}
      ><${RemoteFlow} remote=${picked.remote} onDone=${onDone} onBack=${back}
    /><//>`;
  }

  if (picked) {
    return html`<${DraftScope} name="gitFlow" part=${true}
      ><${GitFlow}
        account=${picked.account}
        repo=${picked.repo ?? null}
        onDone=${onDone}
        onBack=${back}
    /><//>`;
  }

  return html`<${ImportSearch}
    sources=${sources}
    query=${query}
    setQuery=${setQuery}
    chip=${chip}
    setChip=${setChip}
    onPick=${setPicked}
    onManual=${() => setManual(true)}
    onCancel=${onCancel}
  />`;
};
