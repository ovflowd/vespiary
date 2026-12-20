import { useImperativeHandle, useState } from 'preact/hooks';

import { api } from '../lib/api.mjs';
import { useResource, useSubmit } from '../lib/hooks.mjs';
import { html } from '../lib/html.mjs';
import { choices } from '../lib/model-choices.mjs';
import { providerOptions, useNodes } from '../lib/provider-hosts.mjs';
import { loadSection, patchSection } from '../lib/settings.mjs';
import { toast, toastError } from '../lib/toast.mjs';
import { ActionButton } from './buttons.mjs';
import { DialogActions, Modal } from './dialog.mjs';
import { Field, SelectField, ChipsField, TextField } from './fields.mjs';
import { Badge } from './ui.mjs';

/** @import {Markup} from '../types.d.ts' */
/** @import {Choice,Catalogue} from '../lib/model-choices.mjs' */

/**
 * @param {{selected?:Choice,levels:string[],loading:boolean,refresh:()=>void}} props - Current capabilities
 * @returns {Markup} Discovery controls
 */
const Capabilities = ({ selected, levels, loading, refresh }) =>
  html` <div class="actions">
      <button
        type="button"
        class="small"
        disabled=${loading}
        onClick=${refresh}
      >
        Refresh models
      </button>
      ${selected?.context ? html`<${Badge} plain=${true}>${Math.round(selected.context / 1000)}k context<//>` : null}
      ${levels.length ? html`<${Badge} plain=${true}>${levels.join(' · ')}<//>` : null}
    </div>
    ${selected?.disabledReason ? html`<span class="error">${selected.disabledReason}</span>` : null}`;

/**
 * @param {Choice} m - One available or restricted model
 * @returns {string} Model label and capabilities
 */
const optionText = m =>
  [
    m.label || m.name,
    m.context && `${Math.round(m.context / 1000)}k`,
    m.efforts?.join('/'),
    m.disabledReason,
  ]
    .filter(Boolean)
    .join(' · ');

/** @param {Catalogue | undefined} list - Provider catalogue
 * @param {Choice | undefined} model - Selected model, if listed */
const effortsFor = (list, model) => model?.efforts ?? list?.efforts ?? [];

/**
 * @param {{models:Choice[],list?:Catalogue,value:string,query:string,custom:boolean}} state - Picker state
 * @returns {{selected?:Choice,levels:string[],other:boolean,visible:Choice[]}} Matching options
 */
const filtered = ({ models, list, value, query, custom }) => {
  const selected = models.find(m => m.name === value);
  const levels = effortsFor(list, selected);
  const other = custom || Boolean(value && !selected && list);
  const visible = models.filter(
    m =>
      m === selected ||
      [m.label, m.name]
        .join(' ')
        .toLowerCase()
        .includes(query.trim().toLowerCase())
  );
  return { selected, levels, other, visible };
};

const marker = '\u0001';
/**
 * @param {{error?:string,other:boolean,value:string,list?:Catalogue,visible:Choice[],select:(id:string)=>void}} props - Select state
 * @returns {Markup} Native combobox
 */
const ModelSelect = ({ error, other, value, list, visible, select }) => html`
  <${Field} label="Model" error=${error}>
    ${(/** @type {Record<string,any>} */ wiring) =>
      html`<select
        ...${wiring}
        value=${other ? marker : value}
        onChange=${(/** @type {any} */ event) => {
          const id = event.currentTarget.value;
          select(id);
        }}
      >
        <option value="">Provider default</option>
        ${!list && value ? html`<option value=${value}>${value}</option>` : null}
        ${visible.map(
          m =>
            html`<option
              key=${m.name}
              value=${m.name}
              disabled=${Boolean(m.disabledReason)}
            >
              ${list?.preferredModels?.includes(m.name) ? '★ ' : ''}${optionText(m)}
            </option>`
        )}
        <option value=${marker}>Other…</option>
      </select>`}
  <//>
`;

/**
 * Keep the stored id separate from search text and friendly names.
 * @param {{provider:string,value:string,onInput:(model:string,effort:string)=>void,error?:string,node?:string,effort?:string,onEffort?:(v:string)=>void,catalogue?:Catalogue}} props - Model field
 * @returns {Markup} Model picker
 */
export const ModelPicker = ({
  provider,
  value,
  onInput,
  error,
  node = '',
  effort = '',
  onEffort,
  catalogue,
}) => {
  const [query, search] = useState('');
  const [custom, setCustom] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const { data, loading } = useResource(
    async () => catalogue ?? choices(provider, node, refresh > 0),
    [provider, node, refresh, catalogue]
  );
  const list = catalogue ?? data;
  const models = list?.models ?? [];
  const view = filtered({ models, list, value, query, custom });
  /** @param {string} model - New model ID */
  const changeModel = model => {
    const selected = models.find(m => m.name === model);
    const available = effortsFor(list, selected);
    onInput(model, available.includes(effort) ? effort : '');
  };

  return html`<div class="form">
      <${ModelSelect}
        error=${error}
        other=${view.other}
        value=${value}
        list=${list}
        visible=${view.visible}
        select=${(/** @type {string} */ id) => {
          setCustom(id === marker);
          search('');
          changeModel(id === marker ? '' : id);
        }}
      />
      ${view.other && html`<${TextField} label="Custom model ID" required value=${value} onInput=${changeModel} />`}
      ${!view.other && models.length > 0 && html`<${TextField} label="Search models" type="search" value=${query} onInput=${search} />`}
      <${Capabilities}
        selected=${view.selected}
        levels=${view.levels}
        loading=${loading}
        refresh=${() => setRefresh(refresh + 1)}
      />
    </div>
    ${
      onEffort && view.levels.length
        ? html`<${SelectField}
            label="Effort"
            value=${effort || ''}
            onChange=${onEffort}
            options=${[{ value: '', label: 'Provider default' }, ...view.levels]}
          />`
        : null
    }`;
};

/**
 * @param {{job:any, reload:()=>void, showRef:import('preact').RefObject<(() => void) | null>}} props - Job, refresh and editor trigger
 * @returns {Markup} The queued job’s provider and model dialog
 */
export const JobModelDialog = ({ job, reload, showRef }) => {
  const [open, setOpen] = useState(false);
  const [provider, setProvider] = useState(job.provider);
  const [{ model, effort }, setTarget] = useState(job);
  const nodes = useNodes(open);
  /** Reset the draft on every open. */
  const show = () => {
    setProvider(job.provider);
    setTarget(job);
    setOpen(true);
  };
  useImperativeHandle(showRef, () => show, [job]);
  const form = useSubmit(async () => {
    try {
      await api.post(`/jobs/${encodeURIComponent(job.id)}/model`, {
        provider,
        model: model?.trim() || null,
        effort: effort || null,
      });
      setOpen(false);
      reload();
    } catch (error) {
      toastError(error);
    }
  });
  return html`<${Modal}
    open=${open}
    title="Job provider and model"
    onClose=${() => setOpen(false)}
    onSubmit=${form.onSubmit}
    busy=${form.busy}
  >
    <${SelectField}
      label="Provider"
      value=${provider}
      options=${providerOptions(nodes, provider).filter(option => !job.accountId || option.value === job.provider)}
      onChange=${(/** @type {string} */ id) => {
        setProvider(id);
        setTarget({ model: '', effort: '' });
      }}
    />
    <${ModelPicker}
      key=${provider}
      provider=${provider}
      node=${job.nodeAffinity}
      value=${model ?? ''}
      onInput=${(/** @type {string} */ id, /** @type {string} */ level) => setTarget({ model: id, effort: level })}
      effort=${effort}
      onEffort=${(/** @type {string} */ level) => setTarget({ model, effort: level })}
    />
    <${DialogActions} label="Set model" onCancel=${() => setOpen(false)} />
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
 * @param {{target:any,onChange:(next:any)=>void,node?:string,fixed?:boolean}} props - Target and edit handler
 * @returns {Markup} Target fields
 */
export const TargetFields = ({ target, onChange, node, fixed }) => {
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
      node=${node}
      provider=${target.provider}
      value=${target.model ?? ''}
      onInput=${(/** @type {string} */ model, /** @type {string} */ level) => onChange({ ...target, model: model || null, effort: level || null })}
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
 * Save one node's preferences without overwriting concurrent swarm edits.
 * @param {{node:any}} props - Node row
 * @returns {Markup} Node settings
 */
export const NodeModels = ({ node }) => {
  const [entry, setEntry] = useState(/** @type {any} */ (null));
  const [values, setValues] = useState(/** @type {any} */ ({}));
  /** Load on open to keep the node list cheap. */
  const open = async () => {
    try {
      const swarm = await loadSection('swarm');
      const rows = swarm.value.nodeModels ?? [];
      setValues(
        Object.fromEntries(
          rows
            .filter((/** @type {any} */ r) => r.nodeId === node.id)
            .map((/** @type {any} */ r) => [r.provider, r])
        )
      );
      setEntry(swarm);
    } catch (error) {
      toastError(error);
    }
  };
  const form = useSubmit(async () => {
    try {
      const rows = (entry.value.nodeModels ?? []).filter(
        (/** @type {any} */ r) => r.nodeId !== node.id
      );
      for (const [provider, pref] of Object.entries(
        /** @type {Record<string,any>} */ (values)
      )) {
        if (pref.model || pref.effort) {
          rows.push({ ...pref, provider, nodeId: node.id });
        }
      }
      await patchSection('swarm', { nodeModels: rows }, entry.version);
      setEntry(null);
      toast('Node preferences saved.', 'ok');
    } catch (error) {
      toastError(error);
    }
  });
  return html`<button type="button" class="small" onClick=${open}>
      Model settings
    </button>
    <${Modal}
      open=${Boolean(entry)}
      title=${`Models on ${node.name}`}
      onClose=${() => setEntry(null)}
      onSubmit=${form.onSubmit}
      busy=${form.busy}
    >
      <${ModelPreferences}
        values=${values}
        onChange=${setValues}
        node=${node.id}
      />
      <${DialogActions} label="Save" onCancel=${() => setEntry(null)} />
    <//> `;
};
