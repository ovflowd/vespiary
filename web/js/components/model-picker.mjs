import { useState } from 'preact/hooks';

import { api } from '../lib/api.mjs';
import { useResource, useSubmit } from '../lib/hooks.mjs';
import { html } from '../lib/html.mjs';
import { isAdmin } from '../lib/rights.mjs';
import { loadSection, patchSection } from '../lib/settings.mjs';
import { toast, toastError } from '../lib/toast.mjs';
import { ActionButton } from './buttons.mjs';
import { DialogActions, Modal } from './dialog.mjs';
import { ChipsField } from './fields.mjs';
import { ModelPicker } from './model-popover.mjs';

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
 * @param {()=>void} reload - Refresh the queue after a write
 */
const useJobTarget = (job, reload) => {
  const [project, scope] = useState(false);
  const [provider, select] = useState(job.provider);
  const [saved, update] = useState(/** @type {Selection|null} */ (null));

  const defaults = useResource(
    async () =>
      project
        ? api.get(`/projects/${encodeURIComponent(job.projectId)}`)
        : null,
    [project, job.projectId]
  );
  const target =
    saved ??
    selection(project ? defaults.data?.providerOverrides?.[provider] : job);
  /**
   * @param {Selection} next - Model and effort
   * @param {string} [agent] - New provider for an unpinned job
   */
  const save = async (next, agent = provider) => {
    if (project) {
      try {
        const updated = await saveProjectModel(defaults.data, agent, next);
        defaults.replace(updated);
      } catch (error) {
        await defaults.reload();
        throw error;
      }
    } else {
      const resolved = await saveJobModel(job.id, agent, next);
      update(resolved);
      reload();
    }
    select(agent);
  };
  /** @param {string} id - New provider for the active scope */
  const switchProvider = async id => {
    if (project) {
      select(id);
      update(null);
    } else {
      await save({ model: null, effort: null }, id);
    }
  };
  /** @param {boolean} active - Edit project defaults */
  const reset = active => {
    scope(active);
    update(null);
    select(job.provider);
  };
  return {
    provider,
    project,
    defaults,
    target,
    save,
    switchProvider,
    reset,
  };
};

/**
 * @param {{job:any,reload:()=>void,denied?:string|null,showRef?:import('preact').RefObject<(() => void) | null>}} props - Queue control
 * @returns {Markup} Queued job and optional project preference
 */
export const JobModelButton = ({ job, reload, denied, showRef }) => {
  const { provider, project, defaults, target, save, switchProvider, reset } =
    useJobTarget(job, reload);
  return html`<${ModelPicker}
    label=${`Model of ${job.title}`}
    denied=${denied}
    showRef=${showRef}
    onProvider=${job.accountId ? undefined : switchProvider}
    role=${job.mode === 'ro' ? 'research' : 'swarm'}
    provider=${provider}
    node=${project ? '' : job.nodeAffinity}
    labels=${project ? defaults.data?.labels : job.labels}
    value=${target.model ?? ''}
    effort=${target.effort}
    apply=${save}
    pending=${project && !defaults.data}
    onOpen=${() => reset(false)}
  >
    ${
      job.projectId &&
      isAdmin() &&
      html`<div class="model-scope" role="group" aria-label="Apply to">
        ${['This job only', 'Project default'].map(
          (title, i) =>
            html`<button
              type="button"
              class="small"
              aria-pressed=${project === Boolean(i)}
              onClick=${() => reset(Boolean(i))}
            >
              ${title}
            </button>`
        )}
      </div>`
    }
    ${defaults.error && html`<span class="error">${defaults.error.message}</span>`}
  <//>`;
};

/**
 * Edit just this agent's ordered preferences with a settings version check.
 * @param {{provider:string}} props - Provider id
 * @returns {Markup} Preferences dialog
 */
export const PreferredModels = ({ provider }) => {
  const [version, setVersion] = useState(/** @type {number|null} */ (null));
  const [values, setValues] = useState(/** @type {string[]} */ ([]));
  /** Load the latest order when editing starts. */
  const show = async () => {
    try {
      const entry = await loadSection('providers');
      setValues(entry.value[provider].preferredModels);
      setVersion(entry.version);
    } catch (error) {
      toastError(error);
    }
  };
  const form = useSubmit(async () => {
    if (version === null) {
      return;
    }
    try {
      await patchSection(
        'providers',
        { [provider]: { preferredModels: values } },
        version
      );
      setVersion(null);
      toast('Preferred models saved.', 'ok');
    } catch (error) {
      toastError(error);
    }
  });
  return html`<${ActionButton} class="small" onClick=${show}
      >Preferred models<//
    >
    <${Modal}
      open=${version !== null}
      title=${`Preferred models for ${provider}`}
      onClose=${() => setVersion(null)}
      onSubmit=${form.onSubmit}
      busy=${form.busy}
    >
      <${ChipsField}
        label="Preferred models"
        hint="The first is the default for new jobs. Remove and add again to move a model to the end."
        values=${values}
        onChange=${setValues}
      />
      <${DialogActions} label="Save" onCancel=${() => setVersion(null)} />
    <//>`;
};

/**
 * Edit a single provider target, clearing incompatible choices together.
 * @param {{target:any,onChange:(next:any)=>void,node?:string,fixed?:boolean,role?:ProviderRole}} props - Target and edit handler
 * @returns {Markup} Target fields
 */
export const TargetFields = ({ target, onChange, node, fixed, role }) =>
  html`<${ModelPicker}
    summary
    role=${role}
    node=${node}
    provider=${target.provider}
    value=${target.model ?? ''}
    effort=${target.effort}
    onProvider=${fixed ? undefined : (/** @type {string} */ provider) => onChange({ ...target, provider, model: null, effort: null })}
    apply=${(/** @type {Selection} */ next) => onChange({ ...target, ...next })}
  />`;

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
    label=${`Models on ${node.name}`}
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
