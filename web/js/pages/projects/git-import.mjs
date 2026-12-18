import { useState } from 'preact/hooks';

import {
  CheckField,
  ChipsField,
  SelectField,
  TextField,
} from '../../components/fields.mjs';
import { FormFooter } from '../../components/forms/form-footer.mjs';
import { Icon } from '../../components/icons.mjs';
import { IntegrationIcon } from '../../components/integration-icon.mjs';
import { api } from '../../lib/api.mjs';
import { useDraft, useResource, useSubmit } from '../../lib/hooks.mjs';
import { html } from '../../lib/html.mjs';
import { toast } from '../../lib/toast.mjs';
import { JobToolsField } from '../git/job-tools.mjs';
import {
  accountIcon,
  gitImportBody,
  kindLabel,
  projectNameFrom,
} from './sources.mjs';

/** @import { Markup } from '../../types.d.ts' */

/**
 * A repository URL typed by hand, for SSH keys and hosts without an API.
 *
 * @param {{ account: any, onPick: (repo: any) => void, onBack: () => void }}
 * props - The account, what picking does, and going back to the search
 * @returns {Markup} The form
 */
const TypedRepo = ({ account, onPick, onBack }) => {
  const [url, setUrl] = useState('');

  return html`<div class="stack">
    <div class="row">
      <button type="button" class="small" onClick=${onBack}>
        <${Icon} name="back" />Back
      </button>
      <span class="with-icon">
        <${IntegrationIcon} kind=${accountIcon(account)} size="small" />
        <strong>${account.label}</strong>
      </span>
      <span class="muted small">${account.host}</span>
    </div>
    <form
      class="form"
      onSubmit=${(/** @type {SubmitEvent} */ event) => {
        event.preventDefault();
        onPick({
          path: url.trim(),
          url: url.trim(),
          defaultBranch: null,
          canPush: null,
        });
      }}
    >
      <${TextField}
        label="Repository URL"
        value=${url}
        onInput=${setUrl}
        required=${true}
        mono=${true}
        placeholder=${account.method === 'ssh' ? `git@${account.host}:org/repo.git` : `https://${account.host}/org/repo.git`}
        hint=${`${account.label} has git access only, with no API to list its repositories.`}
      />
      <div class="row"><button type="submit" class="primary">Next</button></div>
    </form>
  </div>`;
};

/**
 * The branch to start jobs from, the repository's default preselected.
 *
 * @param {{ account: any, repo: any, value: string, onChange: (value: string) => void }}
 * props - The account, the repository, the branch and its change handler
 * @returns {Markup} The field
 */
const BranchField = ({ account, repo, value, onChange }) => {
  const branches = useResource(
    signal =>
      api.get(
        `/sources/git/${encodeURIComponent(account.id)}/branches?repo=${encodeURIComponent(repo.url ?? repo.path)}`,
        { signal }
      ),
    [account.id, repo.path]
  );
  /** @type {string[]} */
  const names = branches.data?.branches ?? [];
  const fallback = branches.data?.defaultBranch ?? repo.defaultBranch ?? '';

  if (branches.error || names.length === 0) {
    return html`<${TextField}
      label="Default branch"
      value=${value}
      onInput=${onChange}
      placeholder=${fallback || 'repository default'}
      hint=${branches.error ? `Branches could not be listed: ${branches.error.message}` : undefined}
    />`;
  }

  return html`<${SelectField}
    label="Default branch"
    value=${value || fallback}
    onChange=${onChange}
    options=${names}
  />`;
};

/**
 * The commit profile, the host's default unless one is picked.
 *
 * @param {{ value: string, onChange: (value: string) => void }} props - The
 * profile id and its change handler
 * @returns {Markup} The field
 */
const ProfileField = ({ value, onChange }) => {
  const profiles = useResource(
    signal => api.get('/git/profiles', { signal }),
    []
  );
  /** @type {any[]} */
  const list = profiles.data?.profiles ?? [];

  return html`<${SelectField}
    label="Commit profile"
    value=${value}
    onChange=${onChange}
    options=${[
      { value: '', label: 'The host’s default' },
      ...list.map(profile => ({
        value: profile.id,
        label: `${profile.name} (${profile.userEmail})`,
      })),
    ]}
  />`;
};

/**
 * Whether jobs push their branches and get gh or glab, as the account allows.
 *
 * @param {{ account: any, repo: any, push: boolean, setPush: (value: boolean) => void, tools: boolean, setTools: (value: boolean) => void }}
 * props - The account, the repository and the two options with their setters
 * @returns {Markup} The fields
 */
const GitOptions = ({ account, repo, push, setPush, tools, setTools }) =>
  html`<${CheckField}
      label="Push job branches to the remote"
      checked=${push}
      onChange=${setPush}
      hint=${repo.canPush === false ? 'This credential cannot push to the repository.' : undefined}
    />
    <${JobToolsField}
      tools=${account.jobTools}
      checked=${tools}
      onChange=${setTools}
    />`;

/**
 * The setup command and the commit profile.
 *
 * @param {{ draft: { setupCommand: string, profile: string }, set: (key: 'setupCommand' | 'profile') => (value: string) => void }}
 * props - The draft and its setter factory
 * @returns {Markup} The fields
 */
const SetupAndProfile = ({ draft, set }) =>
  html`<div class="form-grid">
    <${TextField}
      label="Setup command"
      value=${draft.setupCommand}
      onInput=${set('setupCommand')}
      mono=${true}
      placeholder="npm ci"
    />
    <${ProfileField} value=${draft.profile} onChange=${set('profile')} />
  </div>`;

/**
 * Step 3 for a repository: name, branch, setup, profile, pushing and gh/glab,
 * then create. POST /projects/import.
 *
 * @param {{ account: any, repo: any, onDone: (project: any) => void, onBack: () => void }}
 * props - The account, the repository, what to do once created, and going
 * back
 * @returns {Markup} The form
 */
const GitSettings = ({ account, repo, onDone, onBack }) => {
  const [draft, set] = useDraft({
    name: projectNameFrom(repo.path),
    branch: '',
    setupCommand: '',
    profile: '',
  });
  const [labels, setLabels] = useState(/** @type {string[]} */ ([]));
  const [push, setPush] = useState(false);
  const [tools, setTools] = useState(false);
  const form = useSubmit(async () => {
    const project = await api.post(
      '/projects/import',
      gitImportBody(account, repo, { ...draft, labels, push, tools })
    );
    toast(`Project ${project.name} imported.`, 'ok');
    onDone(project);
  });

  return html`<form class="form" onSubmit=${form.onSubmit}>
    <p class="with-icon muted small">
      <${IntegrationIcon} kind=${accountIcon(account)} size="small" />
      <span
        >From <code>${repo.path}</code> with ${account.label}
        (${kindLabel(accountIcon(account))})</span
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
      <${BranchField}
        account=${account}
        repo=${repo}
        value=${draft.branch}
        onChange=${set('branch')}
      />
    </div>
    <${SetupAndProfile} draft=${draft} set=${set} />
    <${ChipsField} label="Labels" values=${labels} onChange=${setLabels} />
    <${GitOptions}
      account=${account}
      repo=${repo}
      push=${push}
      setPush=${setPush}
      tools=${tools}
      setTools=${setTools}
    />
    <${FormFooter}
      busy=${form.busy}
      label="Import project"
      onCancel=${onBack}
      cancelLabel="Back"
      error=${form.error}
    />
  </form>`;
};

/**
 * The Git part of the import: a repository picked from the search goes
 * straight to its settings; an account that cannot list asks for a URL
 * first.
 *
 * @param {{ account: any, repo: any, onDone: (project: any) => void, onBack: () => void }}
 * props - The account, the repository picked (null to type one), what to do
 * once created, and going back to the search
 * @returns {Markup} The current step
 */
export const GitFlow = ({ account, repo: picked, onDone, onBack }) => {
  const [typed, setTyped] = useState(/** @type {any} */ (null));
  const repo = picked ?? typed;

  if (!repo) {
    return html`<${TypedRepo}
      account=${account}
      onPick=${setTyped}
      onBack=${onBack}
    />`;
  }

  return html`<${GitSettings}
    account=${account}
    repo=${repo}
    onDone=${onDone}
    onBack=${picked ? onBack : () => setTyped(null)}
  />`;
};
