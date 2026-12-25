import { useState } from 'preact/hooks';

import { levelName } from '../../components/effort-scale.mjs';
import { ModelPicker } from '../../components/model-popover.mjs';
import { SkeletonText } from '../../components/skeleton.mjs';
import { orchestratorDefaults } from '../../lib/default-model.mjs';
import { providerLabel } from '../../lib/format.mjs';
import { html } from '../../lib/html.mjs';
import {
  display,
  modelRow,
  prettyModelName,
} from '../../lib/model-choices.mjs';
import { savedDefault } from '../../lib/provider-default.mjs';
import { useProviderModels } from '../../lib/provider-models.mjs';
import { isAdmin } from '../../lib/rights.mjs';

/** @import { Selection } from '../../components/model-popover.mjs' */

/**
 * @param {string} provider - Provider id
 * @param {import('../../lib/model-choices.mjs').Catalogue|null} known - Its catalogue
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
 * @param {import('../../lib/model-choices.mjs').Catalogue} known - Its catalogue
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

/** @param {{provider:string}} props - Provider whose settings the card edits */
export const AgentDefault = ({ provider }) => {
  const known = useProviderModels(provider);
  const [draft, select] = useState(
    /** @type {Selection} */ ({ model: null, effort: null })
  );
  /** Reset the editor to the saved choice. */
  const reset = () => select({ model: null, effort: null });
  const name = providerLabel(provider);
  const effort =
    known && ['claude', 'codex'].includes(provider)
      ? defaultEffort(provider, known)
      : '';

  return html`<div class="stack">
    ${
      known === undefined
        ? html`<${SkeletonText} count=${2} label="Loading the default model" />`
        : html`<p class="small muted">
            <span>Default model · ${defaultName(provider, known)}</span>
            ${effort && html`<br /><span>Default effort · ${effort}</span>`}
          </p>`
    }
    ${
      isAdmin() &&
      html`<div>
        <${ModelPicker}
          provider=${provider}
          label=${`Change ${name} default`}
          triggerContent=${`Change ${name} default`}
          value=${draft.model ?? ''}
          effort=${draft.effort}
          defaults=${orchestratorDefaults}
          apply=${select}
          onOpen=${reset}
          onProviderDefaultSaved=${reset}
        />
      </div>`
    }
  </div>`;
};
