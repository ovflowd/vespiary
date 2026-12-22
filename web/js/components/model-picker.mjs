import { useEffect, useState } from 'preact/hooks';

import { api } from '../lib/api.mjs';
import { FINISHED_STATES } from '../lib/constants.mjs';
import { useResource, useSubmit } from '../lib/hooks.mjs';
import { html } from '../lib/html.mjs';
import { jobRole } from '../lib/provider-hosts.mjs';
import { deniedReason, isAdmin } from '../lib/rights.mjs';
import { loadSection, patchSection } from '../lib/settings.mjs';
import { toast, toastError } from '../lib/toast.mjs';
import { AccountChoice } from './account-status.mjs';
import { useModelName } from './agent-label.mjs';
import { DialogActions, Modal } from './dialog.mjs';
import { FilterChips } from './filter-chips.mjs';
import { Icon } from './icons.mjs';
import { IntegrationIcon } from './integration-icon.mjs';
import { ModelPicker } from './model-popover.mjs';
import { Tooltip } from './tooltip.mjs';

export { ModelPicker };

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

/**
 * A reset can resolve to an inherited model with different effort levels.
 * @param {string} id - Job id
 * @param {string} provider - Provider id
 * @param {Selection} next - Requested preference
 * @returns {Promise<Selection>} Resolved job selection
 */
const saveJobModel = async (id, provider, next) => {
  const updated = await api.post(`/jobs/${encodeURIComponent(id)}/model`, {
    provider,
    ...next,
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
 * @param {any} job - Queued job
 * @param {(()=>void)|undefined} reload - Refresh the queue after a write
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
    apply: project ? save : update,
    confirm: project ? undefined : () => save(target),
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
 */
const useJobLabel = job => {
  const reported = FINISHED_STATES.includes(job.state) && job.metadata?.model;
  const model = reported || job.model || '';
  const name = useModelName(job.provider, model) || 'Provider default';
  const label = [name, job.effort].filter(Boolean).join(' ');
  const detail = [
    job.provider,
    model,
    job.accountId,
    job.metadata?.fallback?.reason,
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
      ><button
        type="button"
        class="agent-label"
        aria-disabled="true"
        aria-label=${`${label} · ${reason}`}
      >
        ${content}
      </button><//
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

/** Ordered defaults shared by provider settings and the integration card.
 * @param {{provider:string,values:string[],onChange:(models:string[])=>void}} props - Provider preferences
 */
export const PreferenceList = ({ provider, values = [], onChange }) =>
  html`<fieldset class="form">
    <legend>Preferred models</legend>
    <small
      >The first is the default for new jobs. Remove and add again to move a
      model to the end.</small
    >
    ${values.map(
      (value, index) =>
        html`<div class="actions control-row">
          <${ModelPicker}
            summary
            provider=${provider}
            value=${value}
            label=${`Preference ${index + 1}`}
            onInput=${(/** @type {string} */ model) => onChange(model ? values.with(index, model) : values.toSpliced(index, 1))}
          />
          <button
            type="button"
            onClick=${() => onChange(values.toSpliced(index, 1))}
          >
            Remove ${index + 1}
          </button>
        </div>`
    )}
    <${ModelPicker}
      provider=${provider}
      value=""
      label="Add preferred model"
      triggerContent="Add preferred model"
      onInput=${(/** @type {string} */ model) => {
        if (model && !values.includes(model)) {
          onChange([...values, model]);
        }
      }}
    />
  </fieldset>`;

/**
 * Edit just this agent's ordered preferences with a settings version check.
 * @param {{provider:string,close:()=>void}} props - Provider id and dismissal
 * @returns {Markup} Preferences dialog
 */
export const PreferredModels = ({ provider, close }) => {
  const { data, error: loadError } = useResource(async () => {
    const entry = await loadSection('providers');
    return {
      version: entry.version,
      values: entry.value[provider].preferredModels,
    };
  }, [provider]);
  const [draft, setDraft] = useState(/** @type {string[]|null} */ (null));
  const values = draft ?? data?.values;
  useEffect(() => {
    if (loadError) {
      toastError(loadError);
      close();
    }
  }, [loadError]);
  const form = useSubmit(async () => {
    if (!data) {
      return;
    }
    try {
      await patchSection(
        'providers',
        { [provider]: { preferredModels: values } },
        data.version
      );
      close();
      toast('Preferred models saved.', 'ok');
    } catch (error) {
      toastError(error);
    }
  });
  return html`<${Modal}
    open=${Boolean(data)}
    title=${`Preferred models for ${provider}`}
    onClose=${close}
    onSubmit=${form.onSubmit}
    busy=${form.busy}
  >
    <${PreferenceList}
      provider=${provider}
      values=${values}
      onChange=${setDraft}
    />
    <${DialogActions} label="Save" onCancel=${close} />
  <//>`;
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
    label="Models"
    detail="Models"
    triggerClass="small icon ghost card-action-icon"
    triggerContent=${html`<${Icon} name="sparkles" /><span class="card-action-label">Models</span>`}
    provider=${provider}
    value=${target?.model ?? ''}
    effort=${target?.effort}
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
