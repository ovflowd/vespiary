import { useState } from 'preact/hooks';

import { api } from '../lib/api.mjs';
import { useResource } from '../lib/hooks.mjs';
import { html } from '../lib/html.mjs';
import { providerOptions, useNodes } from '../lib/provider-hosts.mjs';
import { isAdmin } from '../lib/rights.mjs';
import { loadSection, patchSection } from '../lib/settings.mjs';
import { toast, toastError } from '../lib/toast.mjs';
import { ActionButton } from './buttons.mjs';
import { DialogActions, Modal } from './dialog.mjs';
import { SelectField, ChipsField } from './fields.mjs';
import { ModelPicker } from './model-popover.mjs';

export { ModelPicker };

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
const saveProjectModel = (project, provider, next) => {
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
 * @param {{job:any,provider:string,project:boolean,scope:(active:boolean)=>void,select:(id:string)=>void,update:(value:null)=>void,save:(next:Selection,agent:string)=>Promise<void>}} props - Scope and provider
 * @returns {Markup} Available queue controls
 */
const JobScope = ({ job, provider, project, scope, select, update, save }) => {
  const nodes = useNodes();
  return html`
    ${
      !job.accountId &&
      html`<${SelectField}
        label="Provider"
        value=${provider}
        options=${providerOptions(nodes, provider)}
        onChange=${async (/** @type {string} */ id) => {
          if (project) {
            select(id);
            update(null);
          } else {
            try {
              await save({ model: null, effort: null }, id);
            } catch (err) {
              toastError(err);
            }
          }
        }}
      />`
    }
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
              onClick=${() => {
                scope(Boolean(i));
                select(job.provider);
                update(null);
              }}
            >
              ${title}
            </button>`
        )}
      </div>`
    }
  `;
};

/**
 * @param {{job:any,reload:()=>void,denied?:string|null}} props - Queue control
 * @returns {Markup} Queued job and optional project preference
 */
export const JobModelButton = ({ job, reload, denied }) => {
  const [project, scope] = useState(false);
  const [provider, select] = useState(job.provider);
  const [switching, setSwitching] = useState(false);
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
        await saveProjectModel(defaults.data, agent, next);
      } finally {
        await defaults.reload();
      }
    } else {
      setSwitching(agent !== provider);
      try {
        const resolved = await saveJobModel(job.id, agent, next);
        update(resolved);
        reload();
      } finally {
        setSwitching(false);
      }
    }
    select(agent);
  };
  return html`<${ModelPicker}
    label=${`Model of ${job.title}`}
    denied=${denied}
    provider=${provider}
    node=${project ? '' : job.nodeAffinity}
    value=${target.model ?? ''}
    effort=${target.effort}
    apply=${save}
    pending=${switching || (project && !defaults.data)}
    onOpen=${() => {
      scope(false);
      update(null);
      select(job.provider);
    }}
  >
    <div inert=${switching}>
      <${JobScope}
        ...${{ job, provider, project, scope, select, update, save }}
      />
    </div>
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
  /** Patch only the ordered list. */
  const save = async () => {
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
  };
  return html`<${ActionButton} class="small" onClick=${show}
      >Preferred models<//
    >
    <${Modal}
      open=${version !== null}
      title=${`Preferred models for ${provider}`}
      onClose=${() => setVersion(null)}
      onSubmit=${save}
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
 * @param {{target:any,onChange:(next:any)=>void,node?:string,fixed?:boolean,apply?:(next:Selection)=>Promise<void>}} props - Target and edit handler
 * @returns {Markup} Target fields
 */
export const TargetFields = ({ target, onChange, node, fixed, apply }) => {
  const nodes = useNodes(!fixed);
  return html`<div class="form-grid">
    ${
      fixed
        ? null
        : html`<${SelectField}
            label="Provider"
            value=${target.provider}
            options=${providerOptions(nodes, target.provider)}
            onChange=${(/** @type {string} */ provider) => onChange({ ...target, provider, model: null, effort: null })}
          />`
    }
    <${ModelPicker}
      key=${target.provider}
      apply=${apply}
      node=${node}
      provider=${target.provider}
      value=${target.model ?? ''}
      onInput=${(/** @type {string} */ model) => onChange({ ...target, model: model || null, effort: null })}
      effort=${target.effort}
      onEffort=${(/** @type {string} */ level) => onChange({ ...target, effort: level || null })}
    />
  </div>`;
};

/**
 * Edit one provider's defaults while retaining the other providers.
 * @param {{values:any,onChange:(next:any)=>void,node?:string}} props - Preferences by provider
 * @returns {Markup} Provider-specific preferences
 */
export const ModelPreferences = ({ values, onChange, node }) => {
  const [provider, select] = useState('claude');
  const nodes = useNodes();
  const entry = values[provider];
  const target = typeof entry === 'string' ? { model: entry } : entry;
  return html`<fieldset class="form">
    <legend>Agent defaults</legend>
    <${SelectField}
      label="Provider"
      value=${provider}
      options=${providerOptions(nodes, provider)}
      onChange=${select}
    />
    <${TargetFields}
      target=${{ ...target, provider }}
      node=${node}
      fixed=${true}
      onChange=${(/** @type {any} */ next) => onChange({ ...values, [provider]: { ...target, model: next.model, effort: next.effort } })}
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
  const nodes = useNodes(open);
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
    apply=${save}
    pending=${!entry}
    onOpen=${(/** @type {boolean} */ active) => {
      toggle(active);
      if (active) {
        update(null);
      }
    }}
  >
    <${SelectField}
      label="Provider"
      value=${provider}
      options=${providerOptions(nodes, provider)}
      onChange=${select}
    />
    ${swarm.error && html`<span class="error">${swarm.error.message}</span>`}
  <//>`;
};
