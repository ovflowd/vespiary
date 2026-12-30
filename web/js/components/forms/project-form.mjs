import { api } from '../../lib/api.mjs';
import { clusterPush, CLUSTER_PUSH_NOTE } from '../../lib/branch-push.mjs';
import { html } from '../../lib/html.mjs';
import { toast } from '../../lib/toast.mjs';
import { useDraft } from '../../lib/use-draft.mjs';
import { ChipsField } from '../chips-field.mjs';
import { useProjectSubmit } from '../dialog.mjs';
import { SelectField } from '../fields/select-field.mjs';
import { TextField } from '../fields/text-field.mjs';
import { FormFooter } from './form-footer.mjs';
import { SubmitForm } from './submit-form.mjs';

/** @import { Markup } from '../../types.d.ts' */

const SOURCE_KINDS = [
  { value: 'git', label: 'Git repository (cloned on each node)' },
  { value: 'path', label: 'Local folder on the node' },
];

export const FOLDER_TRUST =
  'Use your own folder only for jobs you trust; a Git URL is safer, as jobs then work in a clone.';

/** Label, placeholder and hint of the source field, per source kind. */
const SOURCE_FIELD = {
  git: {
    label: 'Repository URL',
    placeholder: 'git@github.com:org/repo.git or https://…',
    hint: 'SSH or HTTPS. Enter the URL to choose a Git account for that host.',
  },
  path: {
    label: 'Absolute path',
    placeholder: '/srv/projects/my-app',
    hint: `If the folder is a git repository, each job gets its own worktree. Otherwise only read-only jobs run. ${FOLDER_TRUST}`,
  },
};

/** @typedef {{ name: string, sourceKind: string, source: string, defaultBranch: string, setupCommand: string }} ProjectDraft */

/**
 * @typedef {object} DraftProps
 * @property {ProjectDraft} draft - Field values
 * @property {(key: keyof ProjectDraft) => (value: string) => void} set - Setter
 * factory
 * @property {Record<string, string>} errors - Inline errors
 */

/**
 * Name, source kind and source of a new project.
 *
 * @param {DraftProps & {hosted?: boolean}} props - Field values, a setter
 * factory, the inline errors, and whether only a repository on another host
 * may be added
 * @returns {Markup} The fields
 */
const ProjectSource = ({ draft, set, errors, hosted }) => {
  const field =
    draft.sourceKind === 'git' ? SOURCE_FIELD.git : SOURCE_FIELD.path;
  const setName = set('name');

  return html`<div class="form-grid">
      <${TextField}
        label="Name"
        value=${draft.name}
        onInput=${(/** @type {string} */ value) => setName(value.toLowerCase())}
        required=${true}
        placeholder="my-app"
        hint="Lower-case letters, digits, . - and _."
        error=${errors.name}
      />
      ${
        !hosted &&
        html`<${SelectField}
          label="Source"
          value=${draft.sourceKind}
          onChange=${set('sourceKind')}
          options=${SOURCE_KINDS}
        />`
      }
    </div>
    <${TextField}
      label=${field.label}
      placeholder=${field.placeholder}
      hint=${hosted ? 'A repository on another host, by SSH or HTTPS.' : field.hint}
      value=${draft.source}
      onInput=${set('source')}
      required=${true}
      mono=${true}
      error=${errors.source}
    />`;
};

/**
 * Default branch and setup command of a new project.
 *
 * @param {DraftProps} props - Field values, a setter factory and the inline
 * errors
 * @returns {Markup} The two fields
 */
const BranchAndSetup = ({ draft, set, errors }) =>
  html`<div class="form-grid">
    <${TextField}
      label="Default branch"
      value=${draft.defaultBranch}
      onInput=${set('defaultBranch')}
      placeholder="main"
      hint="Leave empty to use the repository's default. Reviews then get no agent instructions."
      error=${errors.defaultBranch}
    />
    <${TextField}
      label="Setup command"
      value=${draft.setupCommand}
      onInput=${set('setupCommand')}
      placeholder="npm ci"
      mono=${true}
      hint="Runs in each new worktree before the agent starts."
      error=${errors.setupCommand}
    />
  </div>`;

/**
 * @typedef {object} ProjectFormProps
 * @property {(project: any) => void | Promise<void>} onDone - Called with the
 * new project
 * @property {() => void} [onCancel] - The cancel handler
 * @property {(source:string) => string} [accountFor] - Account picked for a clone URL
 * @property {(source: string | null) => Markup} [gitFields] - More fields for
 * a git project, given its URL as typed (null for a local folder)
 * @property {boolean} [hosted] - Only a hosted repository, with no branch or
 * setup command: what an admin of every project may add
 */

/**
 * Automatic checks the selected credential before enabling pushes.
 *
 * @param {{ kind?:string,value:boolean|undefined, onChange:(value:boolean|undefined)=>void }} props - Explicit choice or automatic
 * @returns {Markup} The push setting
 */
export const PushSelect = ({ kind = 'git', value, onChange }) => {
  const selected = value ? 'yes' : 'no';
  return html`<${SelectField}
    label="Push job branches to the remote"
    value=${value === undefined ? 'auto' : selected}
    onChange=${(/** @type {string} */ next) => onChange(next === 'auto' ? undefined : next === 'yes')}
    options=${[
      { value: 'auto', label: 'Automatic' },
      { value: 'yes', label: 'Yes' },
      { value: 'no', label: 'No' },
    ]}
    hint=${clusterPush(kind) ? CLUSTER_PUSH_NOTE : 'Automatic keeps branches local for folders and when push access cannot be verified.'}
  />`;
};

/**
 * Uses the import operation when creation needs a Git account mapping.
 * @param {ProjectDraft} draft - The project fields
 * @param {string[]} labels - Placement labels
 * @param {boolean | undefined} push - The requested push behavior
 * @param {ProjectFormProps['accountFor']} accountFor - Account for the source URL
 * @returns {Promise<{id: string, name: string, warning?: string}>} The project record returned by the create or import endpoint.
 */
const createProject = (draft, labels, push, accountFor) => {
  const name = draft.name.trim();
  const source = draft.source.trim();
  const branch = draft.defaultBranch.trim() || null;
  const setupCommand = draft.setupCommand.trim() || null;
  const account = draft.sourceKind === 'git' ? accountFor?.(source) : '';
  if (account) {
    return api.post('/projects/import', {
      name,
      account,
      repo: source,
      branch,
      setupCommand,
      pushBranches: push,
      labels,
    });
  }
  return api.post('/projects', {
    name,
    sourceKind: draft.sourceKind,
    source,
    defaultBranch: branch,
    setupCommand,
    ...(push === undefined && draft.sourceKind === 'git'
      ? { autoPush: true }
      : { pushBranches: push ?? false }),
    labels,
  });
};

/**
 * Registers a project, using Git import when an explicit account is selected.
 *
 * @param {ProjectFormProps} props - What to do with the new project, the
 * cancel handler and the page's own git fields
 * @returns {Markup} The form
 */
export const ProjectForm = ({
  onDone,
  onCancel,
  gitFields,
  accountFor,
  hosted,
}) => {
  const [draft, set] = useDraft(
    {
      name: '',
      sourceKind: 'git',
      source: '',
      defaultBranch: '',
      setupCommand: '',
      push: /** @type {boolean | undefined} */ (undefined),
      labels: /** @type {string[]} */ ([]),
    },
    'project'
  );

  const form = useProjectSubmit(
    () => createProject(draft, draft.labels, draft.push, accountFor),
    async project => {
      const added = `Project ${project.name} added.`;
      if (project.warning) {
        toast(`${added} Warning: ${project.warning}`);
      } else {
        toast(added, 'ok');
      }
      await onDone(project);
    }
  );

  return html`<${SubmitForm} submission=${form}>
    <${ProjectSource} ...${{ draft, set, hosted }} errors=${form.errors} />
    ${gitFields?.(draft.sourceKind === 'git' ? draft.source : null)}
    ${!hosted && html`<${BranchAndSetup} draft=${draft} set=${set} errors=${form.errors} />`}
    <${ChipsField}
      label="Labels"
      draftState=${form.labelDraft}
      values=${draft.labels}
      onChange=${set('labels')}
      placeholder="gpu, large"
      hint="Jobs only run on nodes whose labels match."
    />
    <${PushSelect}
      kind=${draft.sourceKind}
      value=${draft.push}
      onChange=${set('push')}
    />
    <${FormFooter}
      busy=${form.busy}
      label="Add project"
      onCancel=${onCancel}
      error=${form.error}
    />
  <//>`;
};
