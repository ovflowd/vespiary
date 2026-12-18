import { useState } from 'preact/hooks';

import { api } from '../lib/api.mjs';
import { useResource } from '../lib/hooks.mjs';
import { html } from '../lib/html.mjs';
import { providerOptions, useNodes } from '../lib/provider-hosts.mjs';
import { loadSection, patchSection } from '../lib/settings.mjs';
import { toast, toastError } from '../lib/toast.mjs';
import { ActionButton } from './buttons.mjs';
import { DialogActions, Modal } from './dialog.mjs';
import { Field, SelectField, ChipsField } from './fields.mjs';
import { usePrefixedId } from './ui.mjs';

/** @import {Markup} from '../types.d.ts' */

/**
 * Merge local installations across nodes with the provider's own list.
 * @param {string} provider - Empty for the swarm default
 * @returns {Promise<{preferred:string[],names:string[]}>} Ordered names
 */
const choices = async provider => {
  let id = provider;
  if (!id) {
    const swarm = await loadSection('swarm');
    id = swarm.value.provider;
  }
  const local = ['ollama', 'mlx'].includes(id);
  const [info, cluster] = await Promise.all([
    api.get(`/providers/${encodeURIComponent(id)}/models`).catch(() => null),
    local ? api.get('/models').catch(() => null) : null,
  ]);
  const preferred = info?.preferredModels ?? [];
  const names = new Set(/** @type {string[]} */ (preferred));
  for (const model of info?.models ?? []) {
    names.add(model.name);
  }
  for (const node of cluster?.nodes ?? []) {
    for (const runtime of node.runtimes ?? []) {
      if (runtime.runtime === id) {
        for (const model of runtime.models) {
          names.add(model.name);
        }
      }
    }
  }
  return { preferred, names: [...names] };
};

/**
 * Native suggestions keep unlisted model identifiers editable.
 * @param {{provider:string,value:string,onInput:(v:string)=>void,error?:string}} props - Model field
 * @returns {Markup} Model picker
 */
export const ModelPicker = ({ provider, value, onInput, error }) => {
  const list = usePrefixedId('models');
  const { data } = useResource(() => choices(provider), [provider]);
  return html`<${Field} label="Model" error=${error}>
    ${(/** @type {Record<string,any>} */ wiring) =>
      html`<input
          ...${wiring}
          list=${list}
          autocomplete="off"
          placeholder="Provider default"
          value=${value}
          onInput=${(/** @type {any} */ e) => onInput(e.currentTarget.value)}
        />
        <datalist id=${list}>
          ${data?.names.map(name => html`<option value=${name} label=${data.preferred.includes(name) ? `★ ${name}` : name} />`)}
        </datalist>`}
  <//>`;
};

/**
 * Edit the selected queued job without submitting a stale provider's model.
 * @param {{job:any,reload:()=>void,denied?:string|null}} props - Queue control
 * @returns {Markup} Button and dialog
 */
export const JobModelButton = ({ job, reload, denied }) => {
  const [open, setOpen] = useState(false);
  const [provider, setProvider] = useState(job.provider);
  const [model, setModel] = useState(job.model ?? '');
  const nodes = useNodes(open);
  /** Reset the draft on every open. */
  const show = () => {
    setProvider(job.provider);
    setModel(job.model ?? '');
    setOpen(true);
  };
  /** Save under the queue's state guard. */
  const save = async () => {
    try {
      await api.post(`/jobs/${encodeURIComponent(job.id)}/model`, {
        provider,
        model: model.trim() || null,
      });
      setOpen(false);
      reload();
    } catch (error) {
      toastError(error);
    }
  };
  return html`<${ActionButton}
      class="small"
      label=${`Model of ${job.title}`}
      denied=${denied}
      onClick=${show}
      >Model<//
    >
    <${Modal}
      open=${open}
      title="Job provider and model"
      onClose=${() => setOpen(false)}
      onSubmit=${save}
    >
      <${SelectField}
        label="Provider"
        value=${provider}
        options=${providerOptions(nodes, provider).filter(option => !job.accountId || option.value === job.provider)}
        onChange=${(/** @type {string} */ id) => {
          setProvider(id);
          setModel('');
        }}
      />
      <${ModelPicker} provider=${provider} value=${model} onInput=${setModel} />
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
