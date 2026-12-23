import { useState } from 'preact/hooks';

import { api } from '../lib/api.mjs';
import { useResource } from '../lib/hooks.mjs';
import { html } from '../lib/html.mjs';
import { AccountChoice } from './account-status.mjs';
import { IconButton } from './buttons.mjs';
import { Fieldset, SelectField } from './fields.mjs';
import { ModelPicker, PreferenceList } from './model-picker.mjs';

/** Each project opts into local generation by choosing an installed model.
 * @param {{models:Record<string,string>,onChange:(models:Record<string,string>)=>void}} props - Project overrides
 */
const SuggestionModels = ({ models = {}, onChange }) => {
  const [id, setProject] = useState('');
  const projects = useResource(signal => api.get('/projects', { signal }), []);
  /** @type {import('./project-link.mjs').Project[]} */
  const rows = projects.data?.projects ?? [];
  /** @param {string} key - Project id */
  const name = key => rows.find(row => row.id === key)?.name ?? key;
  const available = rows.filter(row => !Object.hasOwn(models, row.id));
  /** @param {string} key - Project id */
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

/** Render model-only settings without offering effort the schema cannot store.
 * @param {string} path - Section
 * @param {string} key - Setting
 * @param {any} value - Section draft
 * @param {(value:any)=>void} onChange - Edit section
 */
export const modelSetting = (path, key, value, onChange) => {
  /** @param {unknown} next - Updated setting */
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
