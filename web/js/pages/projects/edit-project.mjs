import { useState } from 'preact/hooks';

import { DialogActions } from '../../components/dialog.mjs';
import { CheckField, ChipsField, TextField } from '../../components/fields.mjs';
import { GitPolicy } from '../../components/git-policy.mjs';
import { IntegrationIcon } from '../../components/integration-icon.mjs';
import { ModelPreferences } from '../../components/model-picker.mjs';
import { FormError, Time } from '../../components/ui.mjs';
import { api } from '../../lib/api.mjs';
import { clusterPush, CLUSTER_PUSH_NOTE } from '../../lib/branch-push.mjs';
import { useDraft } from '../../lib/hooks.mjs';
import { html } from '../../lib/html.mjs';
import { toast } from '../../lib/toast.mjs';
import { ProjectPolicy } from '../settings/merge-project.mjs';
import { SnapshotSummary, SyncFields } from './file-settings.mjs';
import { AccountField, accountOnHost } from './project-git.mjs';
import {
  gitHostOf,
  isFileProject,
  kindLabel,
  syncBody,
  syncDraft,
} from './sources.mjs';

/** @import { Markup } from '../../types.d.ts' */
/** @import { ProjectGit } from './project-git.mjs' */

/** The label of a project's source field, per kind. */
const SOURCE_LABELS = { git: 'Repository URL', path: 'Path' };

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
        hint=${clusterPush(project.sourceKind) ? CLUSTER_PUSH_NOTE : (!checked && 'Branches stay local while this is off. New projects keep it off when write access cannot be verified.') || undefined}
        onChange=${onChange}
      />`;

/**
 * The default branch and setup command of a project; a file project has
 * its sync options and last snapshot instead of a branch.
 *
 * @param {{ project: any, draft: ReturnType<typeof projectDraft>, set: (key: any) => (value: string) => void }}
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
 * The repository URL a git project's form holds.
 *
 * @param {any} project - The project
 * @param {string} source - The source field as typed
 * @returns {string | null} The URL, or null for a project that is not a
 * repository
 */
const gitSource = (project, source) =>
  project.sourceKind === 'git' ? source : null;

/**
 * Include a changed account in the same patch as its repository URL.
 *
 * @param {any} project - The project
 * @param {any[]} accounts - Available Git accounts
 * @param {Record<string, any>} draft - The form values
 * @param {string} account - The account it had, '' for the default
 * @returns {{ gitAccount?: string | null }} The mapping change, if any
 */
const accountPatch = (project, accounts, draft, account) => {
  if (
    project.sourceKind !== 'git' ||
    (draft.account === null &&
      gitHostOf(project.source) === gitHostOf(draft.source.trim()))
  ) {
    return {};
  }
  const picked = accountOnHost(
    draft.source,
    accounts,
    draft.account ?? account
  );
  return picked === account ? {} : { gitAccount: picked || null };
};

/**
 * The head of the edit form: the source's icon and kind, and when it was
 * added.
 *
 * @param {{ project: any, icon: string }} props - The project and its
 * source's icon kind
 * @returns {Markup} The heading line
 */
const SourceHeading = ({ project, icon }) =>
  html`<p class="with-icon">
    <${IntegrationIcon} kind=${icon} size="small" />
    <span class="name-and-line">
      <strong>${kindLabel(icon)}</strong>
      <span class="muted small">Added <${Time} at=${project.createdAt} /></span>
    </span>
  </p>`;

/** @param {any} project - Saved project */
export const projectDraft = project => ({
  // Null leaves the mapping alone, while '' explicitly picks the host default.
  account: /** @type {string | null} */ (null),
  preferences: project.providerOverrides ?? {},
  mergeQueue: project.providerOverrides?.mergeQueue,
  pushBranches: project.pushBranches,
  labels: /** @type {string[]} */ (project.labels),
  source: project.source,
  policy: JSON.stringify(project.providerOverrides?.gitPolicy ?? {}, null, 2),
  defaultBranch: project.defaultBranch ?? '',
  setupCommand: project.setupCommand ?? '',
  ...syncDraft(project.sync),
});

/**
 * Normalize both drafts the same way, including empty fields and sync limits.
 *
 * @param {any} project - The original project
 * @param {ReturnType<typeof projectDraft>} draft - The form values
 * @returns {Record<string, unknown>} Editable project fields
 */
const projectFields = (project, draft) => ({
  source: draft.source.trim(),
  providerOverrides: {
    ...draft.preferences,
    mergeQueue: draft.mergeQueue,
    ...(draft.policy !==
    JSON.stringify(project.providerOverrides?.gitPolicy ?? {}, null, 2)
      ? { gitPolicy: JSON.parse(draft.policy) }
      : {}),
  },
  ...(isFileProject(project)
    ? { sync: syncBody(draft) }
    : { defaultBranch: draft.defaultBranch.trim() || null }),
  setupCommand: draft.setupCommand.trim() || null,
  pushBranches: draft.pushBranches,
  labels: draft.labels,
});

/**
 * Send only edits. Replaying a stale URL would move the repository back
 * and clear the account another editor just mapped.
 *
 * @param {any} project - The project when the editor opened
 * @param {ReturnType<typeof projectDraft>} draft - The form values
 * @param {any[]} accounts - Available Git accounts
 * @param {string} account - Original mapped account or the empty string
 * @returns {Record<string, unknown>} The PATCH body
 */
export const projectPatch = (project, draft, accounts, account) => {
  const initial = projectFields(project, projectDraft(project));
  const fields = projectFields(project, draft);
  const changes = Object.entries(fields).filter(
    ([key, value]) => JSON.stringify(value) !== JSON.stringify(initial[key])
  );
  return {
    ...Object.fromEntries(changes),
    ...accountPatch(project, accounts, draft, account),
  };
};

/**
 * Edits the source, Git account, branch, setup command, labels and push option of a
 * project; a file project has sync options instead of a branch. Its source's
 * icon and kind head the form.
 *
 * @param
 * {{ project: any, icon: string, git: ProjectGit, onDone: () => void, onCancel: () => void }}
 * props - The project, its source's icon kind, what to do after saving, and
 * the cancel handler
 * @returns {Markup} The form
 */
export const EditProject = ({ project, icon, git, onDone, onCancel }) => {
  const [initial] = useState(project);
  const row = git.rows.get(project.id);
  const account = row?.accountFrom === 'mapping' ? row.accountId : '';
  const [draft, set] = useDraft(projectDraft(initial));
  const [error, setError] = useState(/** @type {string | null} */ (null));

  /** @param {SubmitEvent} event - The form's submit */
  const submit = async event => {
    event.preventDefault();
    setError(null);

    try {
      const body = projectPatch(initial, draft, git.accounts, account);
      await api.patch(`/projects/${encodeURIComponent(project.id)}`, body);

      toast('Project saved.', 'ok');
      onDone();
    } catch (caught) {
      setError(/** @type {Error} */ (caught).message);
    }
  };

  return html`<form class="form" onSubmit=${submit}>
    <${SourceHeading} project=${project} icon=${icon} />
    <${TextField}
      label=${SOURCE_LABELS[/** @type {'git' | 'path'} */ (project.sourceKind)] ?? 'Folder on the remote'}
      value=${draft.source}
      onInput=${set('source')}
      mono=${true}
    />
    <${AccountField}
      source=${gitSource(project, draft.source)}
      accounts=${git.accounts}
      value=${draft.account ?? account}
      onChange=${set('account')}
    />
    <${BranchAndSync} project=${project} draft=${draft} set=${set} />
    <${ChipsField}
      label="Labels"
      values=${draft.labels}
      onChange=${set('labels')}
    />
    <${ModelPreferences}
      values=${draft.preferences}
      onChange=${set('preferences')}
    />
    <${PushOption}
      project=${project}
      checked=${draft.pushBranches}
      onChange=${set('pushBranches')}
    />
    <${PolicyDetails}
      project=${project}
      policy=${draft.mergeQueue}
      edit=${set('mergeQueue')}
    />
    ${!isFileProject(project) && html`<${GitPolicy} project=${project.id} value=${draft.policy} onInput=${set('policy')} />`}
    <${FormError} message=${error} />
    <${DialogActions} onCancel=${onCancel} label="Save" />
  </form>`;
};

/** @param {{project:any,policy:any,edit:(value:any)=>void}} props - Project queue draft */
function PolicyDetails({ project, policy, edit }) {
  return html`
    ${
      project.sourceKind === 'git' &&
      html`<details>
        <summary>Merge queue</summary>
        <${ProjectPolicy}
          project=${project}
          patch=${policy ?? {}}
          edit=${edit}
        />
      </details>`
    }
  `;
}
