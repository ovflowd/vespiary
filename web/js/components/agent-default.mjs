import { useState } from 'preact/hooks';

import { orchestratorDefaults } from '../lib/default-model.mjs';
import { providerLabel } from '../lib/format.mjs';
import { html } from '../lib/html.mjs';
import { display, modelRow, prettyModelName } from '../lib/model-choices.mjs';
import { savedDefault } from '../lib/provider-default.mjs';
import { useProviderModels } from '../lib/provider-models.mjs';
import { loadSection, patchSection } from '../lib/settings.mjs';
import { ActionButton } from './buttons/action-button.mjs';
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
 * @param {{provider:string,label:string,enabled?:boolean,reload:()=>void,children?:Markup}} props - Provider settings and other gear actions
 * @returns {Markup} Markup for the model picker.
 */
export const AgentSettings = ({
  provider,
  label,
  enabled,
  reload,
  children,
}) => {
  const [draft, select] = useState(
    /** @type {Selection} */ ({ model: null, effort: null })
  );
  /**
   * Reset the editor to the saved choice.
   * @returns {void} No return value.
   */
  const reset = () => select({ model: null, effort: null });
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
  return html`<${ModelPicker}
    provider=${provider}
    label=${label}
    detail=${label}
    triggerClass="small icon ghost"
    triggerContent=${html`<${Icon} name="settings" />`}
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
    ${
      enabled !== undefined &&
      html`<${ActionButton} class="small ghost" onClick=${toggle}>
        <${Icon}
          name=${enabled ? 'pause' : 'play'}
        />${enabled ? 'Disable' : 'Enable'}
      <//>`
    }
    ${children}
  <//>`;
};
