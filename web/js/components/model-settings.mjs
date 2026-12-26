import { useState } from 'preact/hooks';

import { api } from '../lib/api.mjs';
import { html } from '../lib/html.mjs';
import { useProjects } from '../lib/resources.mjs';
import { useResource } from '../lib/use-resource.mjs';
import { AccountChoice } from './account-status.mjs';
import { IconButton } from './buttons/icon-button.mjs';
import { Fieldset } from './fields/fieldset.mjs';
import { SelectField } from './fields/select-field.mjs';
import { ModelPicker, PreferenceList } from './model-picker.mjs';

/** @import { Markup } from '../types.d.ts' */
/** @import { Choice } from '../lib/model-choices.mjs' */
/** @import { Project } from './project-link.mjs' */

/** Each project opts into local generation by choosing an installed model.
 * @param {{models:Record<string,string>,onChange:(models:Record<string,string>)=>void}} props - Project overrides
 * @returns {Markup} Markup for “Models that suggest memories”.
 */
const SuggestionModels = ({ models = {}, onChange }) => {
  const [id, setProject] = useState('');
  const projects = useProjects();
  /** @type {Project[]} */
  const rows = projects.data?.projects ?? [];
  /**
   * @param {string} key - Project id
   * @returns {string} The project display name, falling back to its identifier.
   */
  const name = key => rows.find(row => row.id === key)?.name ?? key;
  const available = rows.filter(row => !Object.hasOwn(models, row.id));
  /**
   * @param {string} key - Project id
   * @returns {(model: string) => void} The project display name, falling back to its identifier.
   */
  const choose = key => (/** @type {string} */ model) => {
    const next = { ...models };
    if (model) {
      next[key] = model;
    } else {
      delete next[key];
    }
    onChange(next);
    setProject('');
  };
  return html`<${Fieldset} legend="Models that suggest memories">
    ${Object.entries(models).map(
      ([key, value]) =>
        html`<div class="setting-item" key=${key}>
          <div>
            <${ModelPicker}
              summary
              provider="ollama"
              label=${name(key)}
              value=${value}
              onInput=${choose(key)}
            />
          </div>
          <${IconButton}
            icon="trash"
            label=${`Remove ${name(key)}`}
            onClick=${() => choose(key)('')}
          />
        </div>`
    )}
    <${SelectField}
      label="Add project"
      value=${id}
      onChange=${setProject}
      options=${[{ value: '', label: 'Choose a project' }, ...available.map(row => ({ value: row.id, label: row.name }))]}
    />
    ${projects.error && html`<span class="error">${projects.error.message}</span>`}
    ${id && !Object.hasOwn(models, id) && html`<${ModelPicker} summary provider="ollama" label=${`Add model for ${name(id)}`} value="" onInput=${choose(id)} />`}
  <//>`;
};

/**
 * @param {{provider:string,value:string|null,onChange:(model:string|null)=>void}} props - Saved local model and draft setter
 * @returns {Markup} Markup for “Default model”, or no content when hidden.
 */
const LocalModel = ({ provider, value: selected, onChange }) => {
  const value = selected ?? '';
  const listing = useResource(
    signal => api.get(`/providers/${provider}/models?refresh=1`, { signal }),
    [provider]
  );
  /** @type {Choice[]} */
  const models = listing.data?.models ?? [];
  const name = value.startsWith(`${provider}/`)
    ? value.slice(provider.length + 1)
    : value;
  const running = listing.data?.running;
  const missing = name && !models.some(model => model.name === name);
  let hint = '';
  if (listing.loading) {
    hint = 'Checking available models…';
  } else if (listing.error || !running) {
    hint = 'Cannot check available models. Check the server connection.';
  } else if (missing) {
    hint =
      'This model is unavailable on this node. Choose an installed model or install it first.';
  } else if (!models.length) {
    hint = 'No models are installed on this node.';
  }
  const options = missing
    ? [
        ...models,
        {
          name,
          disabledReason: running ? 'Unavailable' : 'Not verified',
        },
      ]
    : models;
  return html`<${ModelPicker}
      summary
      provider=${provider}
      label="Default model"
      value=${name}
      catalogue=${{ models: options, efforts: [] }}
      refreshCatalogue=${listing.reload}
      onInput=${(/** @type {string} */ model) => onChange(model || null)}
    />
    ${hint && html`<span class="hint" role="status">${hint}</span>`}`;
};

/** Render model-only settings without offering effort the schema cannot store.
 * @param {string} path - Section
 * @param {string} key - Setting
 * @param {any} value - Section draft
 * @param {(value:any)=>void} onChange - Edit section
 * @returns {Markup} Markup for “Review provider”, or no content when hidden.
 */
export const modelSetting = (path, key, value, onChange) => {
  /**
   * @param {unknown} next - Updated setting
   * @returns {void} No return value.
   */
  const change = next => onChange({ ...value, [key]: next });
  if (path === 'swarm.review' && key === 'provider') {
    return html`<${ModelPicker}
        summary
        inherit
        providerOnly
        label="Review provider"
        provider=${value.provider ?? ''}
        value=""
        onProvider=${(/** @type {string} */ id) => onChange({ ...value, provider: id || null, account: null, accountFailover: false })}
      /><${AccountChoice} target=${value} onChange=${onChange} />`;
  }
  if (path === 'swarm' && key === 'memorySuggestionModels') {
    return html`<${SuggestionModels}
      models=${value[key]}
      onChange=${change}
    />`;
  }
  if (path === 'swarm' && key === 'memoryEmbeddingModel') {
    return html`<${Fieldset} legend="Model that finds memories">
      <${ModelPicker}
        summary
        label="Memory embedding model"
        provider="ollama"
        value=${value[key] ?? ''}
        onInput=${(/** @type {string} */ model) => change(model || null)}
      />
    <//>`;
  }
  if (['providers.ollama', 'providers.mlx'].includes(path)) {
    return localSetting(path.slice(10), key, value.model, change);
  }
  if (path.startsWith('providers.') && key === 'preferredModels') {
    return html`<${PreferenceList}
      provider=${path.slice(10)}
      values=${value[key]}
      onChange=${change}
    />`;
  }
  if (path.startsWith('providers.') && key === 'model') {
    const provider = path.slice(10);
    return html`<${ModelPicker}
      summary
      label="Default model"
      provider=${provider}
      value=${value.model ?? ''}
      onInput=${(/** @type {string} */ model) => change(model || (provider === 'perplexity' ? 'sonar-pro' : null))}
    />`;
  }
  return null;
};

/** @param {string} provider - Local runtime
 * @param {string} key - Setting
 * @param {string|null} model - Selected model
 * @param {(value:string|null)=>void} change - Update the draft
 * @returns {Markup} Markup for the local model, or no content when hidden.
 */
function localSetting(provider, key, model, change) {
  // A handled but empty field prevents the generic form adding a second editor.
  if (key === 'preferredModels') {
    return [];
  }
  return key === 'model'
    ? html`<${LocalModel}
        provider=${provider}
        value=${model}
        onChange=${change}
      />`
    : null;
}
