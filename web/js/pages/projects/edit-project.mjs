import { useState } from 'preact/hooks';

import { ChipsField } from '../../components/chips-field.mjs';
import { CiSettings } from '../../components/ci.mjs';
import { DialogActions, useDialogSubmit } from '../../components/dialog.mjs';
import { DraftStatus } from '../../components/draft-status.mjs';
import { CheckField } from '../../components/fields/check-field.mjs';
import { FormLock, Locked } from '../../components/fields/form-lock.mjs';
import { TextField } from '../../components/fields/text-field.mjs';
import { CpuFields } from '../../components/forms/cpu-fields.mjs';
import { FOLDER_TRUST } from '../../components/forms/project-form.mjs';
import { IntegrationIcon } from '../../components/integration-icon.mjs';
import { ModelPreferences } from '../../components/model-picker.mjs';
import { Notice } from '../../components/notice.mjs';
import { FormError } from '../../components/ui/form-error.mjs';
import { Time } from '../../components/ui/time.mjs';
import { clusterPush, CLUSTER_PUSH_NOTE } from '../../lib/branch-push.mjs';
import { useDraftValue, useClearDraft } from '../../lib/draft-scope.mjs';
import { html } from '../../lib/html.mjs';
import { isFileProject, kindLabel } from '../../lib/project-sources.mjs';
import { isAdmin, mayEverywhere } from '../../lib/rights.mjs';
import { toast } from '../../lib/toast.mjs';
import { ProjectPolicies, ruleProps } from '../settings/merge-project.mjs';
import { SnapshotSummary, SyncFields } from './file-settings.mjs';
import { saveProject, useProjectDraft } from './project-draft.mjs';
import { EditAccountField } from './project-git.mjs';
import { ProjectTokens } from './project-tokens.mjs';
import { ReviewSettings } from './review-settings.mjs';

/** @import { Submission, Markup } from '../../types.d.ts' */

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
      <${Locked} locked=${!isAdmin()}>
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
      <//>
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

/**
 * Show the source and the account that applies to its current host.
 * @param {{project:any, icon:string, git:ProjectGit, form:ReturnType<typeof useProjectDraft>}} props - Project form
 * @returns {Markup} The source-specific repository and account fields
 */
const SourceFields = ({
  project,
  icon,
  git,
  form,
  form: { values: draft, set },
}) => html`
  ${
    !isAdmin() &&
    html`<p class="muted small">Greyed settings are an owner’s to change.</p>`
  }
  <${SourceHeading} project=${project} icon=${icon} />
  <${Locked} locked=${!isAdmin()}>
    <${TextField}
      label=${SOURCE_LABELS[/** @type {'git' | 'path'} */ (project.sourceKind)] ?? 'Folder on the remote'}
      value=${draft.source}
      onInput=${set('source')}
      mono=${true}
      hint=${project.sourceKind === 'path' ? FOLDER_TRUST : undefined}
    />
    ${
      // Accounts are not everybody's to list.
      (isAdmin() || git.accountReady) &&
      html`<${EditAccountField}
        source=${gitSource(project, draft.source)}
        git=${git}
        row=${git.rows.get(project.id)}
        value=${draft.account}
        onChange=${set('account')}
      />`
    }
    ${
      isAdmin() &&
      git.accountReady &&
      (project.sourceKind === 'git' ||
        git.rows.get(project.id)?.projectAccounts?.length > 0) &&
      html`<${ProjectTokens}
        row=${git.rows.get(project.id)}
        accounts=${git.accounts}
        form=${form}
      />`
    }
    ${
      !isFileProject(project) &&
      html`<${TextField}
        label="Job branch patterns"
        value=${draft.jobBranchPatterns}
        onInput=${set('jobBranchPatterns')}
        placeholder="feat/ui-*, fix/api-*"
        hint="Owners can allow jobs to push new branches. Separate names or prefixes ending in * with commas. Leave blank for Vespiary names only. Protected branches stay blocked."
      />`
    }
  <//>
  <${BranchAndSync} project=${project} draft=${draft} set=${set} />
`;

/**
 * The labels jobs of the project need, which place them on the cluster's nodes.
 *
 * @param
 * {{ values: string[], onChange: (values: string[]) => void, form: ReturnType<typeof useProjectDraft> }}
 * props - The labels, the change handler and the draft they are part of
 * @returns {Markup} The field
 */
const Labels = ({ values, onChange, form }) => html`
  <${Locked} locked=${!mayEverywhere('manage')}>
    <${ChipsField}
      label="Labels"
      values=${values}
      onChange=${onChange}
      draftEntry=${{ form, path: 'labels' }}
    />
  <//>
`;

/**
 * Edits the source, Git account, branch, setup command, labels and push option of a
 * project; a file project has sync options instead of a branch. Its source's
 * icon and kind head the form.
 *
 * @param
 * {{ project: any, icon: string, git: ProjectGit, onPatched?:(project:any)=>void, onDone: () => void, onCancel: () => void }}
 * props - The project, its source's icon kind, what to do after saving, and
 * the cancel handler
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
  const row = git.rows.get(project.id);
  const account = row?.accountFrom === 'mapping' ? row.accountId : '';
  const form = useProjectDraft(project, account);
  const { values: draft, set } = form;
  const { invalid, panes } = useProjectPolicies(project, form);
  const { notice, submit } = useProjectSave(form, {
    project,
    git,
    onPatched,
    onDone,
    invalid,
  });
  const preferences = {
    values: draft.preferences,
    labels: draft.labels,
    onChange: set('preferences'),
  };
  return html`<form class="form" onSubmit=${submit.onSubmit}>
    <${FormLock} busy=${form.busy || submit.busy}>
      <${SourceFields} ...${{ project, icon, git, form }} />
      <${Labels}
        values=${draft.labels}
        onChange=${set('labels')}
        form=${form}
      />
      <${Locked} locked=${!isAdmin()}
        ><${CpuFields} draft=${draft} set=${set} project
      /><//>
      <${ReviewSettings} ...${preferences} />
      <${ModelPreferences} ...${preferences} />
      <${PushOption}
        project=${project}
        checked=${draft.pushBranches}
        onChange=${set('pushBranches')}
      />
      ${project.ci && html`<${CiPane} project=${project} form=${form} />`}
      ${panes}
      <${DraftStatus} form=${form} />
      <${FormError}
        message=${invalid ? 'Correct the project settings above before saving.' : submit.error && html`${notice} <span>${submit.error}</span>`}
      />
      <${DialogActions}
        onCancel=${() => {
          form.discard();
          onCancel();
        }}
        label="Save"
        disabled=${invalid || form.busy || !form.dirty}
      />
    <//>
  </form>`;
};

/** What is watched on GitHub, and whether Vespiary repairs it.
 * @param {{project:any,form:ReturnType<typeof useProjectDraft>}} props - GitHub project and its draft
 * @returns {Markup} The fields */
const CiPane = ({ project, form }) => {
  const { preferences } = form.values;
  /** @param {Record<string,unknown>} changed - New overrides
   * @returns {void} */
  const change = changed =>
    form.set('preferences')({ ...preferences, ...changed });
  return html`<${CiSettings}
      form=${form}
      value=${{ ...project.ci.settings, ...preferences.ci }}
      onChange=${(/** @type {any} */ ci) => change({ ci })}
    />
    <${Locked} locked=${!isAdmin()}
      ><${CheckField}
        label="Repair CI without being asked"
        checked=${preferences.ciRepair?.enabled === true}
        hint="When a step turns red after landing, Vespiary finds out why and repairs broken code, up to 16 jobs a day. Also when a check that was left out fails after landing. A person approves a repair that changes what CI runs."
        onChange=${(/** @type {boolean} */ enabled) => change({ ciRepair: { enabled } })}
    /><//>
    ${preferences.ciRepair?.enabled && project.ci.repairsWait && html`<${Notice} tone="warn"><p>${project.ci.repairsWait}.</p><//>`}`;
};

/**
 * Keep project overrides separate from model preferences and block invalid drafts.
 * @param {any} project - Saved project
 * @param {ReturnType<typeof useProjectDraft>} form - Project fields
 * @returns {{invalid: boolean; panes: Markup}} The policy panes and whether
 * their edits are invalid
 */
function useProjectPolicies(project, form) {
  const { values: draft, set } = form;
  const [queueError, setQueueError] = useState(false);
  const [gitError, setGitError] = useState(false);
  const invalid = queueError || gitError;
  /** @param {Record<string,string>|undefined} commitTrailers - All of them, or
   * none */
  const setTrailers = commitTrailers => {
    const next = { ...draft.preferences, commitTrailers };
    if (!commitTrailers) {
      delete next.commitTrailers;
    }
    set('preferences')(next);
  };
  const panes =
    !isFileProject(project) &&
    html`<${ProjectPolicies}
      locked=${!isAdmin()}
      project=${project}
      draftForm=${form}
      patch=${draft.mergeQueue ?? {}}
      edit=${set('mergeQueue')}
      ...${ruleProps(form)}
      onInvalid=${setQueueError}
      git=${{
        value: draft.policy,
        onInput: set('policy'),
        onInvalid: setGitError,
        trailers: draft.preferences.commitTrailers,
        onTrailers: setTrailers,
      }}
    />`;
  return { invalid, panes };
}

/** @param {ReturnType<typeof useProjectDraft>} form - Editable values
 * @param {Pick<Parameters<typeof EditProject>[0], 'project'|'git'|'onPatched'|'onDone'> & {invalid:boolean}} props - Project and callbacks
 * @returns {{ notice: string; submit: Submission }} The save handler and notice
 * about changes requiring attention
 */
function useProjectSave(form, { project, git, onPatched, onDone, invalid }) {
  const [notice, setNotice] = useDraftValue('project-notice', '');
  const submit = useDialogSubmit(
    async () => {
      if (invalid || form.busy) {
        return;
      }
      const results = await saveProject(form, project, { git, onPatched });
      const error = results.pop();
      setNotice(results.join(' '));
      if (error) {
        throw new Error(error);
      }
      return !form.isDirty();
    },
    saved => {
      if (saved) {
        toast('Project saved.', 'ok');
        onDone();
      }
    },
    useClearDraft(true)
  );

  return { notice, submit };
}
