import { useState } from 'preact/hooks';

import { api } from '../../lib/api.mjs';
import { useDraft, useSubmit } from '../../lib/hooks.mjs';
import { html } from '../../lib/html.mjs';
import { toast } from '../../lib/toast.mjs';
import { CheckField, ChipsField, SelectField, TextField } from '../fields.mjs';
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
    hint: 'Jobs get their own git worktree when the folder is a git repository; otherwise only read-only jobs run.',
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
 * Registers a project (git URL or local folder). POST /projects.
 *
 * @param {{ onDone: (project: any) => void, onCancel?: () => void }} props
 * - Called with the new project, and the cancel handler
 * @returns {Markup} The form
 */
export const ProjectForm = ({ onDone, onCancel }) => {
  const [draft, set] = useDraft({
    name: '',
    sourceKind: 'git',
    source: '',
    defaultBranch: '',
    setupCommand: '',
  });
  const [pushBranches, setPushBranches] = useState(false);
  const [labels, setLabels] = useState(/** @type {string[]} */ ([]));

  const form = useSubmit(async () => {
    const project = await api.post('/projects', {
      name: draft.name.trim(),
      sourceKind: draft.sourceKind,
      source: draft.source.trim(),
      defaultBranch: draft.defaultBranch.trim() || null,
      setupCommand: draft.setupCommand.trim() || null,
      pushBranches,
      labels,
    });
    toast(`Project ${draft.name.trim()} added.`, 'ok');
    onDone(project);
  });

  return html`<form class="form" onSubmit=${form.onSubmit}>
    <${ProjectSource} draft=${draft} set=${set} errors=${form.errors} />
    <${BranchAndSetup} draft=${draft} set=${set} errors=${form.errors} />
    <${ChipsField}
      label="Labels"
      values=${labels}
      onChange=${setLabels}
      placeholder="gpu, large"
      hint="Jobs only run on nodes whose labels match."
    />
    <${CheckField}
      label="Push job branches to the remote"
      checked=${pushBranches}
      onChange=${setPushBranches}
      hint="Needed in a cluster so work done on one node is visible to the others."
    />
    <${FormFooter}
      busy=${form.busy}
      label="Add project"
      onCancel=${onCancel}
      error=${form.error}
    />
  </form>`;
};
