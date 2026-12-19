import { useEffect, useState } from 'preact/hooks';

import { api } from '../lib/api.mjs';
import { providerLabel } from '../lib/format.mjs';
import { html } from '../lib/html.mjs';
import { authState } from '../lib/session.mjs';
import { useCopy } from './buttons.mjs';
import { IntegrationIcon } from './integration-icon.mjs';
import { Tooltip } from './tooltip.mjs';

/** @import { Catalogue } from '../lib/model-choices.mjs' */
/** @import { AuthState, Markup } from '../types.d.ts' */

/** @typedef {{provider:string, model?:string|null, effort?:string|null, accountId?:string|null, metadata?:{fallback?:{reason?:string}}}} Agent */

/** @type {WeakMap<AuthState, Map<string,Promise<Map<string,string>>>>} */
const catalogues = new WeakMap();

/**
 * Share a provider lookup across rows, including while it is in flight.
 * @param {AuthState} session - Current viewer
 * @param {string} provider - Provider id
 * @returns {Promise<Map<string,string>>} Display names by model id
 */
const labelsFor = (session, provider) => {
  const cache = catalogues.get(session) ?? new Map();
  catalogues.set(session, cache);
  let labels = cache.get(provider);
  if (!labels) {
    /** @returns {Promise<Map<string,string>>} The available labels */
    const load = async () => {
      try {
        /** @type {Catalogue} */
        const catalogue = await api.get(
          `/providers/${encodeURIComponent(provider)}/models`
        );
        return new Map(
          catalogue.models.map(model => [model.name, model.label || model.name])
        );
      } catch {
        cache.delete(provider);
        return new Map();
      }
    };
    labels = load();
    cache.set(provider, labels);
  }
  return labels;
};

/**
 * Omit a redundant family prefix and keep custom ids intact.
 * @param {string} id - Stored id
 * @param {string} [label] - Catalogue label, when available
 * @returns {string} Short model name
 */
export const shortModel = (id, label) => {
  const name = label || id;
  if (/^(?:gpt|claude)[ -]/iu.test(name)) {
    return (
      name
        .replace(/^(?:gpt|claude)[ -]/iu, '')
        .replace(/(\d)-(\d)$/u, '$1.$2')
        .replaceAll('-', ' ')
        .replaceAll(/\b[a-z]/gu, letter => letter.toUpperCase()) || id
    );
  }
  return name;
};

/**
 * Keep the full id available even while the catalogue is loading.
 * @param {{provider:string, model:string}} props - Selected model
 * @returns {Markup} Copy control
 */
const Model = ({ provider, model }) => {
  const session = authState.value;
  const [labels, setLabels] = useState(
    /** @type {Map<string,string>|null} */ (null)
  );
  useEffect(() => {
    let active = true;
    /** Ignore a response for a previous session or an unmounted row. */
    const resolve = async () => {
      if (!session?.user) {
        return;
      }
      const result = await labelsFor(session, provider);
      if (active) {
        setLabels(result);
      }
    };
    void resolve();
    return () => {
      active = false;
    };
  }, [session, provider]);
  const [copied, copy] = useCopy(model);
  const name = shortModel(model, labels?.get(model));
  return html`<${Tooltip} content=${model}>
    <button
      type="button"
      class="agent-model"
      onClick=${copy}
      aria-live="polite"
      aria-label=${`${name} · ${copied ? 'Copied' : 'Copy model ID'}`}
    >
      ${copied ? 'Copied' : name}
    </button>
  <//>`;
};

/**
 * The configured agent. A model reported at runtime does not change a
 * provider-default selection.
 * @param {{agent:Agent}} props - Job or orchestrator
 * @returns {Markup} Provider, model and optional effort
 */
export const AgentLabel = ({ agent }) => {
  const { provider, model, effort, accountId } = agent;
  const name = providerLabel(provider);
  const reason = agent.metadata?.fallback?.reason;
  const detail = [name, accountId, typeof reason === 'string' && reason]
    .filter(Boolean)
    .join(' · ');
  return html`<span class="agent-label">
    <${Tooltip} content=${detail}>
      <span class="agent-icon" role="img" aria-label=${name} tabindex="0">
        <${IntegrationIcon} kind=${provider} group="agent" size="small" />
      </span>
    <//>
    ${model ? html`<${Model} key=${`${provider}:${model}`} provider=${provider} model=${model} />` : 'default'}
    ${model && effort ? html`<span class="agent-effort muted" data-effort=${effort}><span class="sr-only">Effort </span>${effort}</span>` : null}
  </span>`;
};
