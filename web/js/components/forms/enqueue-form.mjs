import { useRef } from 'preact/hooks';

import { ModelPicker } from '../../components/model-picker.mjs';
import { api } from '../../lib/api.mjs';
import { jobDefaults } from '../../lib/default-model.mjs';
import { numberInput } from '../../lib/format.mjs';
import { html } from '../../lib/html.mjs';
import {
  jobRole,
  matchesLabels,
  providerChips,
  providerQuery,
  useProviderStatus,
  runsAgents,
  useNodes,
} from '../../lib/provider-hosts.mjs';
import { isAdmin } from '../../lib/rights.mjs';
import { loadSection } from '../../lib/settings.mjs';
import { toast } from '../../lib/toast.mjs';
import { draftFields, useDraftForm } from '../../lib/use-draft-form.mjs';
import { useResource } from '../../lib/use-resource.mjs';
import { useSubmit } from '../../lib/use-submit.mjs';
import { AccountChoice } from '../account-status.mjs';
import { ChipsField } from '../chips-field.mjs';
import { DraftStatus } from '../draft-status.mjs';
import { CheckField } from '../fields/check-field.mjs';
import { FormLock } from '../fields/form-lock.mjs';
import { SelectField } from '../fields/select-field.mjs';
import { TextField } from '../fields/text-field.mjs';
import { MarkdownField } from '../markdown-field.mjs';
import { StartFailure } from '../terms.mjs';
import { FormFooter } from './form-footer.mjs';
import { JobLinkFields, linkFields } from './job-links.mjs';

/** @import { ProviderRole, ProviderList } from '../../lib/provider-hosts.mjs' */
/** @import { Resource } from '../../types.d.ts' */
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
 * Show eligible nodes while retaining the operator's pin during a conflict.
 * @param {ReturnType<typeof useNodes>} nodes - The nodes
 * @param {string[]} labels - Required placement labels
 * @param {string} pin - Selected node
 * @returns {{ options: { value: string; label: string }[]; error: null } | { options: { value: string; label: string }[]; error: string }} The options and options.
 */
const placement = (nodes, labels, pin) => {
  const eligible =
    nodes?.filter(node => runsAgents(node) && matchesLabels(node, labels)) ??
    [];
  const options = [
    { value: '', label: 'Any eligible node' },
    ...eligible.map(node => ({ value: node.id ?? '', label: node.name })),
  ];
  if (!pin || eligible.some(node => node.id === pin)) {
    return { options, error: null };
  }

  const selected = nodes?.find(node => node.id === pin);
  const name = selected?.name ?? pin;
  options.push({ value: pin, label: name });
  if (!nodes) {
    return { options, error: null };
  }

  const missing =
    selected && runsAgents(selected)
      ? labels.filter(label => !matchesLabels(selected, [label]))
      : [];
  const reason = missing.length
    ? `This job requires ${missing.join(', ')}, which ${name} lacks.`
    : `${name} is unavailable for agent jobs.`;
  return {
    options,
    error: `${reason} Change the requirements or choose another node.`,
  };
};

/**
 * The optional fields of a job: agent, mode, priority and base ref.
 *
 * @param
 * {{ model:ReturnType<typeof useJobModel>, labels: string[], draft: Record<string, string>, set: (key: string) => (value: string) => void, errors: Record<string, string>, node: ReturnType<typeof placement>, preset: object }}
 * props - Field values, a setter factory, the inline errors, and what the
 * picker needs to name the defaults
 * @returns {Markup} The field grid
 */
const JobOptions = ({ draft, set, errors, labels, node, model, preset }) =>
  html`<div class="form-grid">
    ${node.options.length > 1 ? html`<${SelectField} label="Node" value=${draft.nodeAffinity} onChange=${set('nodeAffinity')} options=${node.options} error=${node.error} />` : null}
    <${ModelPicker}
      summary
      inherit
      lenient
      label="Job model and effort"
      role=${model.role}
      status=${model.resource}
      provider=${draft.provider}
      value=${draft.model}
      onProvider=${(/** @type {string} */ id) => {
        set('provider')(id);
        set('account')('');
        set('accountFailover')('');
        set('model')('');
        set('effort')('');
      }}
      labels=${labels}
      node=${draft.nodeAffinity}
      effort=${draft.effort}
      ...${preset}
      onEffort=${set('effort')}
      onInput=${set('model')}
      error=${model.error || errors.model}
    />
    <${JobAccount} draft=${draft} set=${set} />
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
      hint="Larger numbers run first (-1000 to 1000)."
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
        options=${[
          ...(!draft.project ? [{ value: '', label: 'Choose a project' }] : []),
          ...projects.map(item => ({ value: item.name, label: item.name })),
        ]}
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
 * What was not chosen is left out, for the settings to give.
 * @param {Record<string, string>} draft - Job fields
 * @returns {{ effort?: string | undefined; model?: string | undefined }} The id and effort.
 */
const jobModel = ({ model, effort }) => {
  const id = model?.trim();
  return { ...(id && { model: id }), ...(effort && { effort }) };
};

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
  const baseRef = draft.baseRef?.trim();

  return {
    project: draft.project,
    title: draft.title?.trim() || titleFromPrompt(draft.prompt ?? ''),
    prompt: draft.prompt,
    priority: numberInput(draft.priority ?? '', 0),
    labels,
    ...(draft.provider ? { provider: draft.provider } : {}),
    ...(draft.account && {
      accountId: draft.account === 'auto' ? null : draft.account,
      accountFailover: draft.accountFailover === 'yes',
    }),
    ...jobModel(draft),
    ...(draft.nodeAffinity ? { nodeAffinity: draft.nodeAffinity } : {}),
    ...(draft.mode ? { mode: draft.mode } : {}),
    ...(baseRef ? { baseRef } : {}),
    ...(gpu ? { gpu: true } : {}),
  };
};

const JOB_DEFAULTS = {
  title: '',
  prompt: '',
  board: '',
  milestone: '',
  account: '',
  accountFailover: '',
  provider: '',
  model: '',
  effort: '',
  nodeAffinity: '',
  mode: '',
  priority: '0',
  baseRef: '',
};

/**
 * @param {Record<string,string>} draft - Job fields
 * @param {ReturnType<typeof useNodes>} nodes - Executors
 * @param {string[]} labels - Placement requirements
 * @param {string|null} placementError - Why no node can run the job
 * @returns {{ role: ProviderRole; resource: Resource<ProviderList | undefined> & { replace: (value: ProviderList | undefined) => void }; error: string | null; pending: boolean; blocked: boolean }} The role, resource, error and pending.
 */
const useJobModel = (draft, nodes, labels, placementError) => {
  // The role and placement can change after the picker closes.
  const resource = useProviderStatus(
    providerQuery(draft.project, draft.nodeAffinity)
  );
  const status = resource.data;
  const role = jobRole({ mode: draft.mode || status?.defaultMode });
  const choice = providerChips(status, nodes, {
    provider: draft.provider,
    role,
    lenient: true,
    node: draft.nodeAffinity,
    labels,
  }).find(item => item.id === draft.provider);
  const error =
    choice?.reason ||
    (choice?.needsModel && !draft.model.trim()
      ? 'Choose a compatible model for this job.'
      : null);
  const pending = Boolean(draft.provider && resource.loading);
  return {
    role,
    resource,
    error,
    pending,
    blocked: Boolean(placementError || error || pending),
  };
};

/**
 * Show the queue placement controls reserved for owners.
 * @param {{edits: ReturnType<typeof useDraftForm>}} props - Job draft
 * @returns {Markup} Markup for “Labels”.
 */
const NodeFields = ({ edits }) =>
  isAdmin() &&
  html`<${ChipsField}
      label="Labels"
      values=${edits.values.labels}
      onChange=${edits.set('labels')}
      draftEntry=${{ form: edits, path: 'labels' }}
      hint="Only nodes with these labels pick it up."
    />
    <${CheckField}
      label="GPU"
      checked=${edits.values.gpu}
      onChange=${edits.set('gpu')}
      hint="Runs on a node labelled gpu, one GPU job at a time, and gives its containers the GPU."
    />`;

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
  const edits = useJobDraft(projects);
  const { values: draft, set } = edits;
  const project = projects.find(item => item.name === draft.project);
  const nodes = useNodes();
  const swarm = useResource(() => loadSection('swarm'), []);
  const requiredLabels = [
    ...(project?.labels ?? []),
    ...draft.labels,
    ...(draft.gpu ? ['gpu'] : []),
  ];
  const node = placement(
    nodes,
    [...new Set(requiredLabels)],
    draft.nodeAffinity
  );
  const model = useJobModel(draft, nodes, requiredLabels, node.error);
  const form = useEnqueueSubmit(edits, onDone, projects, model.blocked);
  return html`<form class="form enqueue-form" onSubmit=${form.onSubmit}>
    <${FormLock} busy=${form.busy}>
      <${JobBasics}
        projects=${projects}
        draft=${project ? draft : { ...draft, project: '' }}
        set=${set}
        errors=${form.errors}
      />
      <${JobLinkFields} draft=${draft} set=${set} form=${form} />
      <${JobOptions}
        draft=${draft}
        set=${set}
        labels=${requiredLabels}
        node=${node}
        model=${model}
        preset=${{
          inherited: swarm.data?.value?.provider,
          defaults: jobDefaults(
            draft,
            swarm.data?.value,
            project?.providerOverrides
          ),
          accountId: draft.account === 'auto' ? null : draft.account,
        }}
        errors=${form.errors}
      />
      <${NodeFields} edits=${edits} />
      <${DraftStatus} form=${edits} />
      <${FormFooter}
        busy=${form.busy}
        disabled=${model.blocked}
        label="Queue job"
        onCancel=${onCancel}
        error=${form.error && html`<${StartFailure} source=${{ error: form.error, provider: draft.provider }} />`}
      />
    <//>
  </form>`;
};

/** @param {ReturnType<typeof useDraftForm>} edits - Job draft
 * @param {(job: any) => void} onDone - Queued callback
 * @param {any[]} projects - Available projects
 * @param {boolean} blocked - Placement or model problem
 * @returns {{ issues: any; setIssues: (value: any) => void; busy: boolean; errors: Record<string, string>; error: string | null; onSubmit: (event: SubmitEvent) => Promise<void>; run: (action: () => Promise<unknown>) => Promise<void> }} The submit and issues.
 */
function useEnqueueSubmit(edits, onDone, projects, blocked) {
  const submit = useSubmit(async () => {
    if (blocked) {
      return;
    }
    let job;
    const saved = await edits.save(
      async ({ values }) => {
        if (!projects.some(item => item.name === values.project)) {
          throw new Error('Choose an available project.');
        }
        job = await api.post('/queue', {
          ...jobBody(values, values.labels, values.gpu),
          ...linkFields(values, values.issues),
        });
      },
      { reset: true }
    );
    if (saved) {
      toast('Job queued.', 'ok');
      if (!edits.isDirty()) {
        onDone(job);
      }
    }
  });
  return {
    ...submit,
    issues: edits.values.issues,
    setIssues: edits.set('issues'),
  };
}

/**
 * @param {any[]} projects - Available projects
 * @returns {ReturnType<typeof useDraftForm>} The enqueue draft and its edit controls, initialized from the available projects.
 */
function useJobDraft(projects) {
  // A project added elsewhere can become the first one while the form is open.
  const first = useRef('');
  first.current ||= projects[0]?.name ?? '';
  const initial = {
    project: first.current,
    ...JOB_DEFAULTS,
    labels: [],
    issues: [],
    gpu: false,
  };
  return useDraftForm({
    key: 'enqueue',
    retainDefault: 'project',
    serverValue: initial,
    fields: draftFields(initial),
  });
}

/**
 * @param {{draft:Record<string,string>,set:(key:string)=>(value:string)=>void}} props - New job
 * @returns {Markup} Markup for the account choice, or no content when hidden.
 */
const JobAccount = ({ draft, set }) => html`
  ${
    isAdmin() &&
    html`<${AccountChoice}
      inherit
      target=${{ provider: draft.provider, account: draft.account === 'auto' ? null : draft.account || undefined, accountFailover: draft.accountFailover === 'yes' }}
      onChange=${(/** @type {any} */ next) => {
        set('account')(next.account === null ? 'auto' : (next.account ?? ''));
        set('accountFailover')(next.accountFailover ? 'yes' : '');
      }}
    />`
  }
`;
