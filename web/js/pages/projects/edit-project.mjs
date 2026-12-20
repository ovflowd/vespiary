import { useState } from 'preact/hooks';

import { useProjectSubmit } from '../../components/dialog.mjs';
import { CheckField, ChipsField, TextField } from '../../components/fields.mjs';
import { FormFooter } from '../../components/forms/form-footer.mjs';
import { SubmitForm } from '../../components/forms/submit-form.mjs';
import { IntegrationIcon } from '../../components/integration-icon.mjs';
import { ModelPreferences } from '../../components/model-picker.mjs';
import { Time } from '../../components/ui.mjs';
import { api } from '../../lib/api.mjs';
import { clusterPush, CLUSTER_PUSH_NOTE } from '../../lib/branch-push.mjs';
import { useDraftValue } from '../../lib/draft-scope.mjs';
import { useDraft } from '../../lib/hooks.mjs';
import { html } from '../../lib/html.mjs';
import { toast } from '../../lib/toast.mjs';
import { ProjectPolicies } from '../settings/merge-project.mjs';
import { SnapshotSummary, SyncFields } from './file-settings.mjs';
import {
  EditAccountField,
  accountOnHost,
  saveAccount,
} from './project-git.mjs';
import { ReviewSettings } from './review-settings.mjs';
import {
  isFileProject,
  kindLabel,
  repoOf,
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
 * What an edit saves, from the form: a file project's sync options, any
 * other's default branch.
 *
 * @param {any} project - The project
 * @param {Record<string, any>} draft - The form values
 * @param {{ pushBranches: boolean, labels: string[],policy?:any }} options - The push
 * option, labels and merge queue policy
 * @returns {Record<string, unknown>} The desired project fields
 */
const patchBody = (project, draft, { pushBranches, labels, policy }) => {
  let overrides = draft.preferences;
  if (policy !== draft.preferences.mergeQueue) {
    overrides = { ...overrides, mergeQueue: policy };
  }
  if (
    draft.policy !== JSON.stringify(draft.preferences.gitPolicy ?? {}, null, 2)
  ) {
    overrides = { ...overrides, gitPolicy: JSON.parse(draft.policy) };
  }
  return {
    providerOverrides: overrides,
    source: draft.source.trim(),
    // A file project's jobs start from its snapshot, never a branch.
    ...(isFileProject(project)
      ? { sync: syncBody(draft) }
      : { defaultBranch: draft.defaultBranch.trim() || null }),
    setupCommand: draft.setupCommand.trim() || null,
    pushBranches,
    labels,
  };
};

/** @typedef {{ body: string, project: any }} SavedProject */

/**
 * Checkpoint the saved draft so a failed account update can retry on its own.
 * @param {any} project - The project as opened
 * @param {SavedProject | null} saved - The last successful patch in this form
 * @param {Record<string, unknown>} body - Project fields in the current draft
 * @param {(project: any) => void} [onPatched] - Publish the successful PATCH
 * @returns {Promise<SavedProject>} The draft and the project it persisted
 */
const saveProject = async (project, saved, body, onPatched) => {
  const serialized = JSON.stringify(body);
  if (serialized === saved?.body) {
    return saved;
  }
  const persisted = saved?.project ?? project;
  const updated = await api.patch(
    `/projects/${encodeURIComponent(persisted.id)}`,
    {
      ...body,
      providerOverrides:
        JSON.stringify(body.providerOverrides) ===
        JSON.stringify(persisted.providerOverrides ?? {})
          ? undefined
          : body.providerOverrides,
      expectedVersion: persisted.version,
    }
  );
  onPatched?.(updated);
  return { body: serialized, project: updated };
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
const projectDraft = project => ({
  account: /** @type {string | null} */ (null),
  preferences: project.providerOverrides ?? {},
  source: project.source,
  policy: JSON.stringify(project.providerOverrides?.gitPolicy ?? {}, null, 2),
  defaultBranch: project.defaultBranch ?? '',
  setupCommand: project.setupCommand ?? '',
  ...syncDraft(project.sync),
});

/**
/**
 * Resolves the account before saving a choice or a move to a new Git host.
 * @param {{git: ProjectGit, source: string | null, originalSource: string, choice: string | null, account: string}} options - The draft choice, sources and stored account
 * @returns {string} The account to persist, '' for the host default
 */
const accountForSave = ({ git, source, originalSource, choice, account }) => {
  const host = source && repoOf(source)?.host;
  if (choice === null && (!host || host === repoOf(originalSource)?.host)) {
    return account;
  }
  if (!git.accountReady) {
    throw new Error(
      'Load Git accounts and mappings before saving this change.'
    );
  }
  return accountOnHost(source, git.accounts, choice ?? account);
};

/**
 * Show the source and the account that applies to its current host.
 * @param {{project:any, icon:string, git:ProjectGit, account:string, draft:ReturnType<typeof projectDraft>, set:(key:any)=>(text:string)=>void}} props - Project form
 */
const SourceFields = ({ project, icon, git, account, draft, set }) => html`
  <${SourceHeading} project=${project} icon=${icon} />
  <${TextField}
    label=${SOURCE_LABELS[/** @type {'git' | 'path'} */ (project.sourceKind)] ?? 'Folder on the remote'}
    value=${draft.source}
    onInput=${set('source')}
    mono=${true}
  />
  <${EditAccountField}
    source=${gitSource(project, draft.source.trim())}
    git=${git}
    value=${draft.account ?? account}
    onChange=${set('account')}
  />
  <${BranchAndSync} project=${project} draft=${draft} set=${set} />
`;

/**
 * The draft a project edit keeps while its route is away, and the save that
 * completes it.
 *
 * @param {{ project: any, git: ProjectGit, onPatched?: (project: any) => void, onDone: () => void }} props
 * - The project, the Git data, the PATCH callback and the full save callback
 * @returns The original project, the draft state and the submission
 */
const useProjectEdit = ({ project, git, onPatched, onDone }) => {
  const [initial] = useDraftValue('original', project);
  const row = git.rows.get(initial.id);
  const account = row?.accountFrom === 'mapping' ? row.accountId : '';
  const [draft, set] = useDraft(projectDraft(initial), 'project');
  const [pushBranches, setPushBranches] = useDraftValue(
    'pushBranches',
    initial.pushBranches
  );
  const [labels, setLabels] = useDraftValue(
    'labels',
    /** @type {string[]} */ (initial.labels)
  );
  const { policy, invalid, panes } = useProjectPolicies(
    initial,
    draft.policy,
    set('policy')
  );
  const [saved, setSaved] = useDraftValue(
    'saved',
    /** @type {SavedProject | null} */ (null)
  );

  const form = useProjectSubmit(
    async () => {
      if (invalid) {
        throw new Error('Correct the project settings above before saving.');
      }
      const picked = accountForSave({
        git,
        source: gitSource(initial, draft.source.trim()),
        originalSource: initial.source,
        choice: draft.account,
        account,
      });
      const body = patchBody(initial, draft, { pushBranches, labels, policy });
      const updated = await saveProject(initial, saved, body, onPatched);
      setSaved(updated);
      if (picked !== account) {
        await saveAccount(initial, row, picked);
      }
    },
    () => {
      toast('Project saved.', 'ok');
      onDone();
    }
  );
  return {
    initial,
    account,
    draft,
    set,
    labels,
    setLabels,
    pushBranches,
    setPushBranches,
    invalid,
    panes,
    form,
  };
};

/**
 * Edits the source, Git account, branch, setup command, labels and push option of a
 * project; a file project has sync options instead of a branch. Its source's
 * icon and kind head the form.
 *
 * @param
 * {{ project: any, icon: string, git: ProjectGit, onPatched?: (project: any) => void, onDone: () => void, onCancel: () => void }}
 * props - The project, its source's icon kind, the project PATCH callback,
 * the full save callback, and the cancel handler
 * @returns {Markup} The form
 */
export const EditProject = ({
  project,
  icon,
  git,
  onPatched,
  onDone,
  onCancel,
}) => {
  const edit = useProjectEdit({ project, git, onPatched, onDone });
  const { initial, account, draft, set, labels, form } = edit;

  return html`<${SubmitForm} submission=${form}>
    <${SourceFields}
      ...${{ project: initial, icon, git, account, draft, set }}
    />
    <${ChipsField} label="Labels" values=${labels} onChange=${edit.setLabels} />
    <${ModelPreferences}
      labels=${labels}
      values=${draft.preferences}
      onChange=${set('preferences')}
    />
    <${ReviewSettings}
      values=${draft.preferences}
      onChange=${set('preferences')}
    />
    <${PushOption}
      project=${initial}
      checked=${edit.pushBranches}
      onChange=${edit.setPushBranches}
    />
    ${edit.panes}
    <${FormFooter}
      busy=${form.busy}
      disabled=${edit.invalid}
      error=${edit.invalid ? 'Correct the project settings above before saving.' : form.error}
      onCancel=${onCancel}
      label="Save"
    />
  <//>`;
};

/**
 * Keep project overrides separate from model preferences and block invalid drafts.
 * @param {any} project - Saved project
 * @param {string} value - Git policy draft
 * @param {(text:string)=>void} onInput - Git policy setter
 */
function useProjectPolicies(project, value, onInput) {
  const [queueError, setQueueError] = useState(false);
  const [gitError, setGitError] = useState(false);
  const invalid = queueError || gitError;
  const [policy, edit] = useDraftValue(
    'mergeQueue',
    project.providerOverrides?.mergeQueue
  );
  const panes =
    !isFileProject(project) &&
    html`<${ProjectPolicies}
      project=${project}
      patch=${policy ?? {}}
      edit=${edit}
      onInvalid=${setQueueError}
      git=${{ value, onInput, onInvalid: setGitError }}
    />`;
  return { policy, invalid, panes };
}
