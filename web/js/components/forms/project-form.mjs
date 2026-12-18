import { useState } from 'preact/hooks';

import { api } from '../../lib/api.mjs';
import { clusterPush, CLUSTER_PUSH_NOTE } from '../../lib/branch-push.mjs';
import { useDraft, useSubmit } from '../../lib/hooks.mjs';
import { html } from '../../lib/html.mjs';
import { toast } from '../../lib/toast.mjs';
import { ChipsField, SelectField, TextField } from '../fields.mjs';
import { FormFooter } from './form-footer.mjs';

/** @import { Markup } from '../../types.d.ts' */

const SOURCE_KINDS = [
  { value: 'git', label: 'Git repository (cloned on each node)' },
  { value: 'path', label: 'Local folder on the node' },
];

/** Label, placeholder and hint of the source field, per source kind. */
const SOURCE_FIELD = {
  git: {
    label: 'Repository URL',
    placeholder: 'git@github.com:org/repo.git or https://…',
    hint: 'SSH or HTTPS. Private repositories need a deploy key or credential helper on every node.',
  },
  path: {
    label: 'Absolute path',
    placeholder: '/srv/projects/my-app',
    hint: 'If the folder is a git repository, each job gets its own worktree. Otherwise only read-only jobs run.',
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
 * @param {DraftProps} props - Field values, a setter factory and the inline
 * errors
 * @returns {Markup} The fields
 */
const ProjectSource = ({ draft, set, errors }) => {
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
      <${SelectField}
        label="Source"
        value=${draft.sourceKind}
        onChange=${set('sourceKind')}
        options=${SOURCE_KINDS}
      />
    </div>
    <${TextField}
      label=${field.label}
      placeholder=${field.placeholder}
      hint=${field.hint}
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
      hint="Leave empty to use the repository's default."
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
 * Registers a project (git URL or local folder). POST /projects.
 *
 * @param {ProjectFormProps} props - What to do with the new project, the
 * cancel handler and the page's own git fields
 * @returns {Markup} The form
 */
export const ProjectForm = ({ onDone, onCancel, gitFields, accountFor }) => {
  const [draft, set] = useDraft({
    name: '',
    sourceKind: 'git',
    source: '',
    defaultBranch: '',
    setupCommand: '',
  });
  const [push, setPush] = useState(
    /** @type {boolean|undefined} */ (undefined)
  );
  const [labels, setLabels] = useState(/** @type {string[]} */ ([]));

  const form = useSubmit(async () => {
    const project = await api.post('/projects', {
      name: draft.name.trim(),
      sourceKind: draft.sourceKind,
      source: draft.source.trim(),
      defaultBranch: draft.defaultBranch.trim() || null,
      setupCommand: draft.setupCommand.trim() || null,
      ...(push === undefined && draft.sourceKind === 'git'
        ? { autoPush: accountFor?.(draft.source.trim()) || true }
        : { pushBranches: push ?? false }),
      labels,
    });
    toast(`Project ${draft.name.trim()} added.`, 'ok');
    await onDone(project);
  });

  return html`<form class="form" onSubmit=${form.onSubmit}>
    <${ProjectSource} draft=${draft} set=${set} errors=${form.errors} />
    ${gitFields?.(draft.sourceKind === 'git' ? draft.source : null)}
    <${BranchAndSetup} draft=${draft} set=${set} errors=${form.errors} />
    <${ChipsField}
      label="Labels"
      values=${labels}
      onChange=${setLabels}
      placeholder="gpu, large"
      hint="Jobs only run on nodes whose labels match."
    />
    <${PushSelect} kind=${draft.sourceKind} value=${push} onChange=${setPush} />
    <${FormFooter}
      busy=${form.busy}
      label="Add project"
      onCancel=${onCancel}
      error=${form.error}
    />
  </form>`;
};
