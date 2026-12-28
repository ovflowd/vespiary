import { useState } from 'preact/hooks';

import { api } from '../lib/api.mjs';
import { FINISHED_STATES } from '../lib/constants.mjs';
import {
  defaultModel,
  orchestratorDefaults,
  queueDefaults,
  swarmDefaults,
} from '../lib/default-model.mjs';
import { html } from '../lib/html.mjs';
import { jobRole } from '../lib/provider-hosts.mjs';
import { useProviderModels } from '../lib/provider-models.mjs';
import { deniedReason, isAdmin } from '../lib/rights.mjs';
import { loadSection, patchSection } from '../lib/settings.mjs';
import { useResource } from '../lib/use-resource.mjs';
import { AccountChoice } from './account-status.mjs';
import { useModelName } from './agent-label.mjs';
import { FilterChips } from './filter-chips.mjs';
import { Icon } from './icons.mjs';
import { IntegrationIcon } from './integration-icon.mjs';
import { ModelPicker } from './model-popover.mjs';
import { Tooltip } from './tooltip.mjs';

/** @import { Resource } from '../types.d.ts' */
/** @import { Dispatch, StateUpdater } from 'preact/hooks' */
/** @import { DefaultsOf } from '../lib/default-model.mjs' */

export { ModelPicker };
export { PreferenceList, ProviderListSetting } from './provider-list.mjs';

/** @import {ProviderRole} from '../lib/provider-hosts.mjs' */
/** @import {Selection} from './model-popover.mjs' */
/** @import {Markup,SettingsEntry} from '../types.d.ts' */

/**
 * @param {any} entry - Legacy string or provider override
 * @returns {Selection} Current model and effort
 */
const selection = entry => ({
  model: typeof entry === 'string' ? entry : (entry?.model ?? null),
  effort: entry?.effort ?? null,
});

/** A queued job keeps what it was queued with, so no setting fills its gaps.
 * @type {DefaultsOf} */
const asQueued = () => ({});

/**
 * A reset can resolve to an inherited model with different effort levels. A
 * level left out is resolved by the daemon.
 * @param {string} id - Job id
 * @param {string} provider - Provider id
 * @param {Selection} next - Requested preference
 * @returns {Promise<Selection>} Resolved job selection
 */
const saveJobModel = async (id, provider, next) => {
  const { model, effort } = next;
  const updated = await api.post(`/jobs/${encodeURIComponent(id)}/model`, {
    provider,
    model,
    ...(effort && { effort }),
  });
  return selection(updated);
};

/**
 * Preserve unrelated policies and other providers when changing one default.
 * @param {any} project - The project snapshot shown in the picker
 * @param {string} provider - Provider id
 * @param {Selection} next - New preference
 * @returns {Promise<any>} Updated project
 */
export const saveProjectModel = (project, provider, next) => {
  const overrides = project.providerOverrides ?? {};
  const previous = overrides[provider];
  return api.patch(`/projects/${encodeURIComponent(project.id)}`, {
    expectedVersion: project.version,
    providerOverrides: {
      ...overrides,
      [provider]: {
        ...(typeof previous === 'object' ? previous : {}),
        ...next,
      },
    },
  });
};

/**
 * Applying no change must not give a queued job the newer defaults.
 * @param {Selection|null} draft - The change, if any
 * @param {(next:Selection)=>Promise<void>} save - Writes it
 * @returns {() => Promise<void>} Callback that runs the deferred operation.
 */
const applyDraft = (draft, save) => async () => {
  if (draft) {
    await save(draft);
  }
};

/**
 * @param {any} job - Queued job
 * @param {(()=>void)|undefined} reload - Refresh the queue after a write
 * @returns {{ current: any; provider: any; project: boolean; defaults: Resource<any> & { replace: (value: any) => void }; target: Selection; defaultsOf: DefaultsOf; apply: Dispatch<StateUpdater<Selection | null>> | ((next: Selection) => Promise<void>); confirm: (() => Promise<void>) | undefined; switchProvider: (id: string) => void; scope: Dispatch<StateUpdater<boolean>>; reset: () => void }} The current, provider, project and defaults.
 */
const useJobTarget = (job, reload) => {
  const [committed, remember] = useState(/** @type {any} */ (null));
  const current =
    committed?.source === job ? { ...job, ...committed.selection } : job;
  const [project, scope] = useState(false);
  const [jobProvider, selectJob] = useState(job.provider);
  const [projectProvider, selectProject] = useState(job.provider);
  const provider = project ? projectProvider : jobProvider;
  const [draft, update] = useState(/** @type {Selection|null} */ (null));

  const defaults = useResource(
    async () =>
      project
        ? api.get(`/projects/${encodeURIComponent(job.projectId)}`)
        : null,
    [project, job.projectId]
  );
  const target = project
    ? selection(defaults.data?.providerOverrides?.[provider])
    : (draft ?? selection(current));
  /**
   * @param {Selection} next - Model and effort
   */
  const save = async next => {
    if (project) {
      try {
        const updated = await saveProjectModel(defaults.data, provider, next);
        defaults.replace(updated);
      } catch (error) {
        await defaults.reload();
        throw error;
      }
    } else {
      const resolved = await saveJobModel(job.id, provider, next);
      remember({ source: job, selection: { provider, ...resolved } });
      reload?.();
    }
  };
  /** @param {string} id - New job provider */
  const switchJobProvider = id => {
    selectJob(id);
    update(selection(null));
  };
  /** Start each editing session with the current job in both scopes. */
  const reset = () => {
    scope(false);
    update(null);
    selectJob(current.provider);
    selectProject(current.provider);
  };
  return {
    current,
    provider,
    project,
    defaults,
    target,
    defaultsOf: project || draft ? queueDefaults : asQueued,
    apply: project ? save : update,
    confirm: project ? undefined : applyDraft(draft, save),
    switchProvider: project ? selectProject : switchJobProvider,
    scope,
    reset,
  };
};

/** @param {any} job - Job snapshot
 * @returns {string|null} Explanation for unavailable edits
 */
const jobRestriction = job => {
  if (FINISHED_STATES.includes(job.state)) {
    return 'Read-only';
  }
  if (job.state !== 'queued') {
    return 'Cannot change: job already running';
  }
  return deniedReason('queue', { id: job.projectId });
};

/** @param {any} job - Configured or reported model
 * @returns {{ content: any; label: string; detail: string }} The content, label and detail.
 */
const useJobLabel = job => {
  const finished = FINISHED_STATES.includes(job.state);
  const model = (finished && job.metadata?.model) || job.model || '';
  // A queued job has every default of the settings, so only the CLI's is left.
  // What a finished one ran on is its own to report.
  const known = useProviderModels(
    model || finished ? '' : job.provider,
    job.accountId
  );
  const unset = defaultModel(job.provider, known, { accountId: job.accountId });
  const name = useModelName(job.provider, model, job.accountId) || unset.short;
  const label = [name, job.effort].filter(Boolean).join(' ');
  const detail = [
    job.provider,
    model,
    job.accountId,
    job.metadata?.fallback?.reason,
    !model && !finished && unset.hint,
  ]
    .filter(Boolean)
    .join(' · ');
  const content = html`<${IntegrationIcon}
      kind=${job.provider}
      group="agent"
      size="small"
    />
    <span class="agent-model truncate">${name}</span>${' '}
    ${job.effort && html`<span class="agent-effort" data-effort=${job.effort}>${job.effort}</span>`}`;
  return { content, label, detail };
};

/**
 * @param {{job:any,reload?:()=>void}} props - Job and refresh callback
 * @returns {Markup} Job selection and optional project preference
 */
export const JobModelButton = ({ job: source, reload }) => {
  const editor = useJobTarget(source, reload);
  const { current: job, project, defaults, target, reset } = editor;
  const { content, label, detail } = useJobLabel(job);
  const reason = jobRestriction(job);
  if (reason) {
    return html`<${Tooltip} content=${`${reason} · ${detail}`}
      ><span class="agent-label"
        ><span class="sr-only">Model </span>${content}</span
      ><//
    >`;
  }
  return html`<${ModelPicker}
    label=${`Model of ${job.title} · ${label}`}
    detail=${detail}
    triggerContent=${content}
    confirm=${editor.confirm}
    onProvider=${job.accountId ? undefined : editor.switchProvider}
    lenient
    role=${jobRole(job)}
    provider=${editor.provider}
    project=${job.projectId}
    node=${project ? '' : job.nodeAffinity}
    labels=${project ? defaults.data?.labels : job.labels}
    value=${target.model ?? ''}
    effort=${target.effort}
    defaults=${editor.defaultsOf}
    accountId=${job.accountId}
    apply=${editor.apply}
    pending=${project && !defaults.data}
    onOpen=${reset}
  >
    ${
      job.projectId &&
      isAdmin() &&
      html`<${FilterChips}
        label="Apply to"
        value=${project ? 'project' : 'job'}
        onChange=${(/** @type {string} */ scope) => editor.scope(scope === 'project')}
        chips=${[
          { value: 'job', label: 'This job only' },
          { value: 'project', label: 'Project default' },
        ]}
      />`
    }
    ${defaults.error && html`<span class="error">${defaults.error.message}</span>`}
  <//>`;
};

/** What the settings of a role take from other settings when left empty.
 * @type {Partial<Record<ProviderRole, DefaultsOf>>} */
const ROLE_DEFAULTS = {
  orchestrator: orchestratorDefaults,
  swarm: swarmDefaults,
};

/**
 * Edit a single provider target, clearing incompatible choices together.
 * @param {{target:any,onChange:(next:any)=>void,node?:string,role?:ProviderRole}} props - Target and edit handler
 * @returns {Markup} Target fields
 */
export const TargetFields = ({ target, onChange, node, role }) =>
  html`<${ModelPicker}
      summary
      role=${role}
      node=${node}
      provider=${target.provider}
      value=${target.model ?? ''}
      effort=${target.effort}
      defaults=${(role && ROLE_DEFAULTS[role]) || queueDefaults}
      accountId=${target.account}
      onProvider=${(/** @type {string} */ provider) => onChange({ ...target, provider, model: null, effort: null, ...(role && { account: null, accountFailover: false }) })}
      apply=${(/** @type {Selection} */ next) => onChange({ ...target, ...next })}
    />${role && html`<${AccountChoice} target=${target} onChange=${onChange} />`}`;

/**
 * Edit one provider's defaults while retaining the other providers.
 * @param {{values:any,onChange:(next:any)=>void,node?:string,labels?:string[]}} props - Preferences by provider
 * @returns {Markup} Provider-specific preferences
 */
export const ModelPreferences = ({ values, onChange, node, labels }) => {
  const [provider, select] = useState('claude');
  const entry = values[provider];
  const target = typeof entry === 'string' ? { model: entry } : entry;
  return html`<fieldset class="form">
    <legend>Agent defaults</legend>
    <${ModelPicker}
      summary
      provider=${provider}
      onProvider=${select}
      labels=${labels}
      node=${node}
      value=${target?.model ?? ''}
      effort=${target?.effort}
      defaults=${queueDefaults}
      apply=${(/** @type {Selection} */ next) => onChange({ ...values, [provider]: { ...target, ...next } })}
    />
  </fieldset>`;
};

/**
 * @param {{node:any,initial?:SettingsEntry|null}} props - Node row and initial tooltip data
 * @returns {Markup} Versioned provider preferences
 */
export const NodeModels = ({ node, initial }) => {
  const [provider, select] = useState('claude');
  const [open, toggle] = useState(false);
  const [saved, update] = useState(/** @type {SettingsEntry|null} */ (null));
  const swarm = useResource(
    async () => (open ? loadSection('swarm') : null),
    [open, node.id]
  );
  const entry = saved ?? swarm.data ?? (open ? null : initial);
  const rows = entry?.value.nodeModels ?? [];
  /** @param {any} row - Node preference
   * @returns {boolean} Whether this row is selected
   */
  const matches = row => row.nodeId === node.id && row.provider === provider;
  const target = rows.find(matches);
  /** @param {Selection} next - New node preference */
  const save = async next => {
    if (!entry) {
      return;
    }
    const other = rows.filter((/** @type {any} */ row) => !matches(row));
    if (next.model || next.effort) {
      other.push({ nodeId: node.id, provider, ...next });
    }
    const result = await patchSection(
      'swarm',
      { nodeModels: other },
      entry.version
    );
    update(result);
  };
  return html`<${ModelPicker}
    label=${`Models on ${node.name}`}
    detail="Models"
    triggerClass="small icon ghost card-action-icon"
    triggerContent=${html`<${Icon} name="sparkles" /><span class="card-action-label">Models on ${node.name}</span>`}
    provider=${provider}
    value=${target?.model ?? ''}
    effort=${target?.effort}
    defaults=${queueDefaults}
    node=${node.id}
    onProvider=${select}
    apply=${save}
    pending=${!entry}
    onOpen=${(/** @type {boolean} */ active) => {
      toggle(active);
      if (active) {
        update(null);
      }
    }}
  >
    ${swarm.error && html`<span class="error">${swarm.error.message}</span>`}
  <//>`;
};
