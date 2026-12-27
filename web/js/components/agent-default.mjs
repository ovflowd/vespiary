import { useState } from 'preact/hooks';

import { orchestratorDefaults } from '../lib/default-model.mjs';
import { providerLabel } from '../lib/format.mjs';
import { html } from '../lib/html.mjs';
import { display, modelRow, prettyModelName } from '../lib/model-choices.mjs';
import { savedDefault } from '../lib/provider-default.mjs';
import { useProviderModels } from '../lib/provider-models.mjs';
import { navigate } from '../lib/router.mjs';
import { settingsPath } from '../lib/settings-search.mjs';
import { loadSection, patchSection } from '../lib/settings.mjs';
import { CardAction } from './card-actions.mjs';
import { levelName } from './effort-scale.mjs';
import { Icon } from './icons.mjs';
import { ModelPicker } from './model-popover.mjs';
import { SkeletonText } from './skeleton.mjs';

/** @import { Catalogue } from '../lib/model-choices.mjs' */
/** @import { Markup } from '../types.d.ts' */

/** @import { Selection } from './model-popover.mjs' */

/**
 * @param {string} provider - Provider id
 * @param {Catalogue|null} known - Its catalogue
 * @returns {string} The model or who chooses it
 */
const defaultName = (provider, known) => {
  if (!known) {
    return 'Unavailable';
  }
  const { model } = savedDefault(known);
  if (model) {
    return modelRow(known, model)?.label || prettyModelName(provider, model);
  }
  return ['mlx', 'ollama', 'perplexity'].includes(provider)
    ? 'None selected'
    : `${providerLabel(provider)} chooses`;
};

/**
 * @param {string} provider - Provider id
 * @param {Catalogue} known - Its catalogue
 * @returns {string} The default effort or who decides it, empty for a saved
 * model that has no effort levels
 */
const defaultEffort = (provider, known) => {
  if (known.defaults?.effortOverride) {
    return 'Set by environment or arguments';
  }
  const { model, effort } = savedDefault(known);
  const { levels, defaultLevel } = display(
    { ...known, defaultEffort: effort },
    model,
    ''
  );
  if (model && !levels.length) {
    return '';
  }
  return defaultLevel
    ? levelName(defaultLevel)
    : `${providerLabel(provider)} chooses`;
};

/**
 * @param {{provider:string}} props - Provider whose settings the card edits
 * @returns {Markup} Markup for “Loading the default model”.
 */
export const AgentDefault = ({ provider }) => {
  const known = useProviderModels(provider);
  const effort =
    known && ['claude', 'codex'].includes(provider)
      ? defaultEffort(provider, known)
      : '';
  return known === undefined
    ? html`<${SkeletonText} count=${1} label="Loading the default model" />`
    : html`<p class="small muted">
        <span>Default model · ${defaultName(provider, known)}</span>
        ${effort && html` · <span>Default effort · ${effort}</span>`}
      </p>`;
};

/**
 * @param {{provider:string,reload:()=>void,denied?:string|null,text?:string}} props - Provider, refresh after saving and the words on the button, which is an icon without them
 * @returns {Markup} The provider's model and effort chooser
 */
export const AgentModels = ({ provider, reload, denied, text }) => {
  const name = providerLabel(provider);
  const label = text ? `${text} for ${name}` : `Models for ${name}`;
  const [draft, select] = useState(
    /** @type {Selection} */ ({ model: null, effort: null })
  );
  /**
   * Reset the editor to the saved choice.
   * @returns {void} No return value.
   */
  const reset = () => select({ model: null, effort: null });
  return html`<${ModelPicker}
    provider=${provider}
    label=${label}
    detail=${denied || label}
    denied=${denied}
    triggerClass=${text ? 'small' : 'small icon ghost card-action-icon'}
    triggerContent=${text ?? html`<${Icon} name="sparkles" /><span class="sr-only">${label}</span>`}
    value=${draft.model ?? ''}
    effort=${draft.effort}
    defaults=${orchestratorDefaults}
    apply=${select}
    onOpen=${reset}
    onProviderDefaultSaved=${() => {
      reset();
      reload();
    }}
  >
    <small>Changes apply to all ${name} accounts.</small>
  <//>`;
};

/**
 * Keep each trigger separate so the card can move it into More.
 * @param {{provider:string,reload:()=>void,denied?:string|null,enabled?:boolean}} props - Provider and optional local runtime switch
 * @returns {Markup} Provider-wide actions
 */
export const providerActions = ({ provider, reload, denied, enabled }) => {
  const name = providerLabel(provider);
  /** Change only the runtime switch, keeping the model and server. */
  const toggle = async () => {
    const { version } = await loadSection('providers');
    await patchSection(
      'providers',
      { [provider]: { enabled: !enabled } },
      version
    );
    reload();
  };
  return html`<${AgentModels}
      provider=${provider}
      reload=${reload}
      denied=${denied}
    />
    <${CardAction}
      label=${`Provider settings for all ${name} accounts`}
      icon="wrench"
      denied=${denied}
      onClick=${() => navigate(settingsPath('providers', provider))}
    />
    ${enabled !== undefined && html`<${CardAction} label=${`${enabled ? 'Disable' : 'Enable'} ${name}`} icon=${enabled ? 'pause' : 'play'} denied=${denied} onClick=${toggle} />`}`;
};
