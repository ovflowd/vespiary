import { useEffect, useState } from 'preact/hooks';

import { api } from '../lib/api.mjs';
import { providerLabel } from '../lib/format.mjs';
import { html } from '../lib/html.mjs';
import { authState } from '../lib/session.mjs';
import { useCopy } from './buttons.mjs';
import { IntegrationIcon } from './integration-icon.mjs';
import { Tooltip } from './tooltip.mjs';
import { TruncatedText } from './truncated-text.mjs';

/** @import { Catalogue } from '../lib/model-choices.mjs' */
/** @import { AuthState, Markup } from '../types.d.ts' */

/** @typedef {{id?:string, provider:string, model?:string|null, effort?:string|null, accountId?:string|null, leaseNode?:string|null, nodeId?:string|null, metadata?:{fallback?:{reason?:string}}}} Agent */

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

/** Resolve the catalogue name once per provider and session.
 * @param {string} provider - Provider id
 * @param {string} model - Stored id
 */
export const useModelName = (provider, model) => {
  const session = authState.value;
  const [labels, setLabels] = useState(
    /** @type {Map<string,string>|null} */ (null)
  );
  useEffect(() => {
    let active = true;
    /** Ignore a response for a previous session or an unmounted row. */
    const resolve = async () => {
      if (!model || !session?.user) {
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
  }, [session, provider, model]);
  return shortModel(model, labels?.get(model));
};

/**
 * Keep the full id available even while the catalogue is loading.
 * @param {{provider:string, model:string, effort?:string|null, icon:Markup, detail:string}} props - Selected model and tooltip
 * @returns {Markup} Copy control
 */
const Model = ({ provider, model, effort, detail, icon }) => {
  const [copied, copy] = useCopy(model);
  const name = useModelName(provider, model);
  return html`<${TruncatedText}
    composite
    text=${copied ? 'Copied' : name}
    detail=${detail}
  >
    <button
      type="button"
      class="agent-label"
      onClick=${copy}
      aria-live="polite"
    >
      ${icon}
      <span class="agent-model truncate">${copied ? 'Copied' : name}</span>
      ${effort ? html`<span class="agent-effort muted" data-effort=${effort}><span class="sr-only">Effort </span>${effort}</span>` : null}
      ${copied ? null : html`<span class="sr-only">Copy model ID</span>`}
    </button>
  <//>`;
};

/**
 * The configured agent. A model reported at runtime does not change a
 * provider-default selection.
 * @param {{agent:Agent}} props - Job or orchestrator
 * @returns {Markup} Provider, model and optional effort
 */
export const AgentLabel = ({ agent }) =>
  html`<${AgentIcon} agent=${agent} labelled />`;

/**
 * Share one tooltip with the copy control when the model label is visible.
 * @param {{agent:Agent,labelled?:boolean,decorative?:boolean}} props - Agent and display mode
 * @returns {Markup} Provider tile and optional model label
 */
export const AgentIcon = ({ agent, labelled, decorative }) => {
  const { provider, model, effort, accountId } = agent;
  // A refresh may reuse this row for another job with the same model.
  const key = `${agent.id ?? ''}:${provider}:${model ?? ''}`;
  const name = providerLabel(provider);
  const reason = agent.metadata?.fallback?.reason;
  const icon = html`<${IntegrationIcon}
    kind=${provider}
    group="agent"
    size="small"
  />`;
  // A picker button already supplies the provider name and availability hint.
  if (decorative) {
    return icon;
  }
  const detail = [
    name,
    model,
    effort,
    accountId,
    agent.leaseNode ?? agent.nodeId,
    typeof reason === 'string' && reason,
  ]
    .filter(Boolean)
    .join(' · ');
  if (!labelled) {
    return html`<${Tooltip} key=${key} content=${detail}>
      <span class="agent-icon" role="img" aria-label=${name} tabindex="0"
        >${icon}</span
      >
    <//>`;
  }
  if (model) {
    return html`<${Model}
      key=${key}
      provider=${provider}
      model=${model}
      effort=${effort}
      icon=${icon}
      detail=${detail}
    />`;
  }
  return html`<${Tooltip} key=${key} content=${detail} toggleOnClick=${false}>
    <span class="agent-label" tabindex="0"> ${icon} default </span>
  <//>`;
};
