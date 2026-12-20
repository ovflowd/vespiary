import { useState } from 'preact/hooks';

import { ModelPicker } from '../../components/model-picker.mjs';
import { api } from '../../lib/api.mjs';
import { numberInput } from '../../lib/format.mjs';
import { useDraft, useSubmit } from '../../lib/hooks.mjs';
import { html } from '../../lib/html.mjs';
import { providerOptions, useNodes } from '../../lib/provider-hosts.mjs';
import { isAdmin } from '../../lib/rights.mjs';
import { toast } from '../../lib/toast.mjs';
import {
  CheckField,
  ChipsField,
  FormLock,
  SelectField,
  TextField,
} from '../fields.mjs';
import { MarkdownField } from '../markdown-field.mjs';
import { StartFailure } from '../terms.mjs';
import { FormFooter } from './form-footer.mjs';

/** @import { Markup } from '../../types.d.ts' */

/** Longest title derived from a prompt, as `vespiary queue add` cuts it. */
const MAX_TITLE = 120;

const MODE_OPTIONS = [
  { value: '', label: 'Swarm default' },
  { value: 'rw', label: 'Read-write' },
  { value: 'ro', label: 'Read-only' },
];

/**
 * The title `vespiary queue add` derives when none is given: the prompt's first
 * line.
 *
 * @param {string} prompt - The job's prompt
 * @returns {string} Its first line, cut to 120 characters
 */
const titleFromPrompt = prompt =>
  (prompt.trim().split('\n')[0] ?? '').slice(0, MAX_TITLE);

/**
 * The optional fields of a job: agent, mode, priority and base ref.
 *
 * @param
 * {{ draft: Record<string, string>, set: (key: string) => (value: string) => void, errors: Record<string, string> }}
 * props - Field values, a setter factory and the inline errors
 * @returns {Markup} The field grid
 */
const JobOptions = ({ draft, set, errors }) => {
  const nodes = useNodes();

  return html`<div class="form-grid">
    <${SelectField}
      label="Provider"
      value=${draft.provider}
      onChange=${(/** @type {string} */ id) => {
        set('provider')(id);
        set('model')('');
        set('effort')('');
      }}
      options=${[
        { value: '', label: 'Swarm default' },
        ...providerOptions(nodes, draft.provider),
      ]}
    />
    ${nodes?.length ? html`<${SelectField} label="Node" value=${draft.nodeAffinity} onChange=${set('nodeAffinity')} options=${[{ value: '', label: 'Any eligible node' }, ...nodes.map((/** @type {any} */ n) => ({ value: n.id, label: n.name }))]} />` : null}
    <${ModelPicker}
      provider=${draft.provider}
      label="Model"
      value=${draft.model}
      key=${draft.provider + draft.nodeAffinity}
      node=${draft.nodeAffinity}
      effort=${draft.effort}
      onEffort=${set('effort')}
      onInput=${(/** @type {string} */ id, /** @type {string} */ effort) => {
        set('model')(id);
        set('effort')(effort);
      }}
      error=${errors.model}
    />
    <${SelectField}
      label="Mode"
      value=${draft.mode}
      onChange=${set('mode')}
      options=${MODE_OPTIONS}
    />
    <${TextField}
      label="Priority"
      type="number"
      min=${-1000}
      max=${1000}
      value=${draft.priority}
      onInput=${set('priority')}
      hint="Higher runs first (-1000 to 1000)."
      error=${errors.priority}
    />
    <${TextField}
      label="Base ref"
      value=${draft.baseRef}
      onInput=${set('baseRef')}
      placeholder="default branch"
      error=${errors.baseRef}
    />
  </div>`;
};

/**
 * Project, title and prompt of a job.
 *
 * @param
 * {{ projects: any[], draft: Record<string, string>, set: (key: string) => (value: string) => void, errors: Record<string, string> }}
 * props - Projects to pick from, field values, a setter factory and the inline
 * errors
 * @returns {Markup} The fields
 */
const JobBasics = ({ projects, draft, set, errors }) =>
  html`<div class="form-grid">
      <${SelectField}
        label="Project"
        value=${draft.project}
        onChange=${set('project')}
        required=${true}
        options=${projects.map(item => ({ value: item.name, label: item.name }))}
        error=${errors.project}
      />
      <${TextField}
        label="Title (optional)"
        value=${draft.title}
        onInput=${set('title')}
        hint="Defaults to the first line of the prompt."
        error=${errors.title}
      />
    </div>
    <${MarkdownField}
      label="Prompt"
      rows=${8}
      value=${draft.prompt}
      onInput=${set('prompt')}
      required=${true}
      hint=${'What the worker agent should do. It runs in its own worktree on branch vespiary/<job id>.'}
      error=${errors.prompt}
    />`;

/**
 * The POST /queue body of a draft: optional fields only when set.
 *
 * @param {Record<string, string>} draft - Field values
 * @param {string[]} labels - Node labels the job needs
 * @param {boolean} [gpu] - Whether its containers get the GPU, as
 * `queue add --gpu`
 * @returns {Record<string, unknown>} The request body
 */
export const jobBody = (draft, labels, gpu = false) => {
  const model = draft.model?.trim();
  const baseRef = draft.baseRef?.trim();

  return {
    project: draft.project,
    title: draft.title?.trim() || titleFromPrompt(draft.prompt ?? ''),
    prompt: draft.prompt,
    priority: numberInput(draft.priority ?? '', 0),
    labels,
    ...(draft.provider ? { provider: draft.provider } : {}),
    ...(model ? { model } : {}),
    ...(draft.effort ? { effort: draft.effort } : {}),
    ...(draft.nodeAffinity ? { nodeAffinity: draft.nodeAffinity } : {}),
    ...(draft.mode ? { mode: draft.mode } : {}),
    ...(baseRef ? { baseRef } : {}),
    ...(gpu ? { gpu: true } : {}),
  };
};

/**
 * Queues a job for the swarm. POST /queue.
 *
 * @param
 * {{ projects: any[], onDone: (job: any) => void, onCancel?: () => void }}
 * props - Projects to pick from, called with the queued job, and the cancel
 * handler
 * @returns {Markup} The form
 */
export const EnqueueForm = ({ projects, onDone, onCancel }) => {
  const [draft, set] = useDraft({
    project: projects[0]?.name ?? '',
    title: '',
    prompt: '',
    provider: '',
    model: '',
    effort: '',
    nodeAffinity: '',
    mode: '',
    priority: '0',
    baseRef: '',
  });
  const [labels, setLabels] = useState(/** @type {string[]} */ ([]));
  const [gpu, setGpu] = useState(false);

  const form = useSubmit(async () => {
    const job = await api.post('/queue', jobBody(draft, labels, gpu));
    toast('Job queued.', 'ok');
    onDone(job);
  });

  return html`<form class="form" onSubmit=${form.onSubmit}>
    <${FormLock} busy=${form.busy}>
      <${JobBasics}
        projects=${projects}
        draft=${draft}
        set=${set}
        errors=${form.errors}
      />
      <${JobOptions} draft=${draft} set=${set} errors=${form.errors} />
      ${
        isAdmin() &&
        html`<${ChipsField}
            label="Labels"
            values=${labels}
            onChange=${setLabels}
            hint="Only nodes with these labels pick it up."
          />
          <${CheckField}
            label="GPU"
            checked=${gpu}
            onChange=${setGpu}
            hint="Runs on a node labelled gpu, one GPU job at a time, and gives its containers the GPU."
          />`
      }
      <${FormFooter}
        busy=${form.busy}
        label="Queue job"
        onCancel=${onCancel}
        error=${form.error && html`<${StartFailure} source=${{ error: form.error, provider: draft.provider }} />`}
      />
    <//>
  </form>`;
};
