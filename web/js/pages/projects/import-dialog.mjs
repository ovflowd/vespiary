import { useState } from 'preact/hooks';

import { ChipsField, TextField } from '../../components/fields.mjs';
import { FormFooter } from '../../components/forms/form-footer.mjs';
import { ProjectForm } from '../../components/forms/project-form.mjs';
import { Icon } from '../../components/icons.mjs';
import { Empty, ErrorNotice, Loaded } from '../../components/ui.mjs';
import { api } from '../../lib/api.mjs';
import { useDraft, useResource, useSubmit } from '../../lib/hooks.mjs';
import { html } from '../../lib/html.mjs';
import { toast } from '../../lib/toast.mjs';
import { SyncFields } from './file-settings.mjs';
import { GitFlow } from './git-import.mjs';
import {
  childPath,
  fileProjectBody,
  kindLabel,
  parentPath,
  projectNameFrom,
} from './sources.mjs';

/** @import { Markup } from '../../types.d.ts' */

/**
 * A Git account to import a repository from.
 *
 * @param {{ account: any, onPick: (account: any) => void }} props - The
 * account and what picking it does
 * @returns {Markup} The choice
 */
const AccountChoice = ({ account, onPick }) =>
  html`<li>
    <button type="button" class="choice" onClick=${() => onPick(account)}>
      <strong>${account.label}</strong>
      <span class="muted small"
        >Git · ${account.host} ·
        ${account.lists ? 'browse repositories' : 'type a URL'}</span
      >
    </button>
  </li>`;

/**
 * A file remote to import a folder from; an SSH one needs its key pinned.
 *
 * @param {{ remote: any, onPick: (remote: any) => void }} props - The remote
 * and what picking it does
 * @returns {Markup} The choice
 */
const RemoteChoice = ({ remote, onPick }) => {
  const unpinned = remote.kind !== 'smb' && !remote.hostKey;

  return html`<li>
    <button
      type="button"
      class="choice"
      disabled=${unpinned}
      title=${unpinned ? 'Pin its host key first' : undefined}
      onClick=${() => onPick(remote)}
    >
      <strong>${remote.name}</strong>
      <span class="muted small"
        >${kindLabel(remote.kind)} ·
        ${remote.host}${remote.share ? `/${remote.share}` : ''}</span
      >
    </button>
  </li>`;
};

/**
 * Step 1: where the project comes from: a Git account, a file remote, or a
 * URL or folder typed by hand.
 *
 * @param {{ onRemote: (remote: any) => void, onAccount: (account: any) => void, onManual: () => void }}
 * props - What picking a remote, an account or the manual option does
 * @returns {Markup} The step
 */
const PickSource = ({ onRemote, onAccount, onManual }) => {
  const remotes = useResource(
    signal => api.get('/sources/remotes', { signal }),
    []
  );
  const accounts = useResource(
    signal => api.get('/sources/git', { signal }),
    []
  );
  /** @type {any[]} */
  const list = remotes.data?.remotes ?? [];
  /** @type {any[]} */
  const gitAccounts = accounts.data?.accounts ?? [];

  return html`<div class="stack">
    <p class="muted">
      Pick where the project comes from. Folders on a file remote are pulled
      into a snapshot each job works on; changes go back only once someone
      approves them.
    </p>
    <${ErrorNotice}
      error=${remotes.error ?? accounts.error}
      retry=${remotes.reload}
    />
    <${Loaded} loading=${remotes.loading || accounts.loading} empty=${false}>
      <ul class="choice-list">
        ${gitAccounts.map(account => html`<${AccountChoice} account=${account} onPick=${onAccount} />`)}
        ${list.map(remote => html`<${RemoteChoice} remote=${remote} onPick=${onRemote} />`)}
        <li>
          <button type="button" class="choice" onClick=${onManual}>
            <strong>Git URL or local folder</strong>
            <span class="muted small">Type the source by hand</span>
          </button>
        </li>
      </ul>
    <//>
  </div>`;
};

/**
 * Step 2: browse a remote's folders and pick one.
 *
 * @param {{ remote: any, onPick: (path: string) => void, onBack: () => void }}
 * props - The remote, what picking a folder does, and going back
 * @returns {Markup} The step
 */
const BrowseRemote = ({ remote, onPick, onBack }) => {
  const [path, setPath] = useState('');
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
    <div class="row">
      <button type="button" class="small" onClick=${onBack}>Back</button>
      <code>${remote.name}:${path || '.'}</code>
      ${
        path
          ? html`<button
              type="button"
              class="small"
              onClick=${() => setPath(parentPath(path))}
            >
              Up
            </button>`
          : null
      }
    </div>
    <${ErrorNotice} error=${listing.error} retry=${listing.reload} />
    <${Loaded}
      loading=${listing.loading}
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
                  <${Icon} name="projects" /> ${entry.name}/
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
 * Step 3: name, setup, labels and sync options, then create.
 *
 * @param {{ remote: any, path: string, onDone: (project: any) => void, onBack: () => void }}
 * props - The remote, the folder, what to do once created, and going back
 * @returns {Markup} The step
 */
const FileSettings = ({ remote, path, onDone, onBack }) => {
  const [draft, set] = useDraft({
    name: projectNameFrom(path || remote.name),
    setupCommand: '',
    exclude: '',
    maxAgeMin: '',
    maxBytes: '',
    maxFiles: '',
    timeoutSec: '',
  });
  const [labels, setLabels] = useState(
    /** @type {string[]} */ ([...remote.labels])
  );
  const form = useSubmit(async () => {
    const project = await api.post(
      '/projects',
      fileProjectBody(remote, { ...draft, path, labels })
    );
    toast(`Project ${project.name} imported.`, 'ok');
    onDone(project);
  });

  return html`<form class="form" onSubmit=${form.onSubmit}>
    <p class="muted small">From <code>${remote.name}:${path || '.'}</code></p>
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
    <${ChipsField} label="Labels" values=${labels} onChange=${setLabels} />
    <${FormFooter}
      busy=${form.busy}
      label="Import project"
      onCancel=${onBack}
      error=${form.error}
    />
  </form>`;
};

/**
 * The Import project flow, as hosted platforms do it: pick a Git account or
 * file remote, browse its repositories or folders, adjust the settings,
 * create. A Git URL or local folder typed by hand falls back to the plain
 * form.
 *
 * @param {{ onDone: (project: any) => void, onCancel: () => void }} props
 * - Called with the new project, and the cancel handler
 * @returns {Markup} The current step
 */
export const ImportProject = ({ onDone, onCancel }) => {
  const [remote, setRemote] = useState(/** @type {any} */ (null));
  const [path, setPath] = useState(/** @type {string | null} */ (null));
  const [account, setAccount] = useState(/** @type {any} */ (null));
  const [manual, setManual] = useState(false);

  if (manual) {
    return html`<${ProjectForm}
      onDone=${onDone}
      onCancel=${() => setManual(false)}
    />`;
  }

  if (account) {
    return html`<${GitFlow}
      account=${account}
      onDone=${onDone}
      onBack=${() => setAccount(null)}
    />`;
  }

  if (!remote) {
    return html`<${PickSource}
        onRemote=${setRemote}
        onAccount=${setAccount}
        onManual=${() => setManual(true)}
      />
      <div class="row">
        <button type="button" onClick=${onCancel}>Cancel</button>
      </div>`;
  }

  if (path === null) {
    return html`<${BrowseRemote}
      remote=${remote}
      onPick=${setPath}
      onBack=${() => setRemote(null)}
    />`;
  }

  return html`<${FileSettings}
    remote=${remote}
    path=${path}
    onDone=${onDone}
    onBack=${() => setPath(null)}
  />`;
};
