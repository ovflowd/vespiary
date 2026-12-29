import { defaultModel, orchestratorDefaults } from '../lib/default-model.mjs';
import { providerLabel } from '../lib/format.mjs';
import { html } from '../lib/html.mjs';
import { modelChoice } from '../lib/model-choices.mjs';
import { useProviderModels } from '../lib/provider-models.mjs';
import { useCopy } from '../lib/use-copy.mjs';
import { IntegrationIcon } from './integration-icon.mjs';
import { Tooltip } from './tooltip.mjs';
import { TruncatedText } from './truncated-text.mjs';

/** @import { Markup } from '../types.d.ts' */

/** @typedef {{id?:string, provider:string, model?:string|null, effort?:string|null, accountId?:string|null, leaseNode?:string|null, nodeId?:string|null, metadata?:{fallback?:{reason?:string}}}} Agent */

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
 * @param {string|null} [accountId] - Pinned account
 * @returns {string} Resolve the catalogue name once per provider and session.
 */
export const useModelName = (provider, model, accountId) => {
  const known = useProviderModels(model ? provider : '', accountId);
  const row = modelChoice(known, model);
  return row.resolvedModel && row.label
    ? row.label
    : shortModel(model, row.label);
};

/**
 * Put the configured effort on its own line in the model tooltip.
 * @param {string} detail - Model details
 * @param {string|null} [effort] - Configured effort
 * @returns {Markup} Model tooltip
 */
export const modelTooltip = (detail, effort) =>
  effort ? html`${detail}<br />${' '}Effort: ${effort}` : detail;

/**
 * Keep the full id available even while the catalogue is loading.
 * @param {{provider:string, model:string, accountId?:string|null, icon:Markup, detail:Markup}} props - Selected model and tooltip
 * @returns {Markup} Copy control
 */
const Model = ({ provider, model, accountId, detail, icon }) => {
  const [copied, copy] = useCopy(model);
  const name = useModelName(provider, model, accountId);
  return html`<${TruncatedText}
    composite
    toggleOnClick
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
      ${copied ? null : html`<span class="sr-only">Copy model ID</span>`}
    </button>
  <//>`;
};

/**
 * An orchestrator nobody chose a model for, with what its provider picks.
 * @param {{agent:Agent, icon:Markup, detail:string}} props - Agent and tooltip
 * @returns {Markup} The label
 */
const DefaultModel = ({
  agent: { provider, accountId, effort },
  icon,
  detail,
}) => {
  const known = useProviderModels(provider, accountId);
  const { short, hint } = defaultModel(provider, known, {
    defaults: orchestratorDefaults(known),
    session: { accountId },
  });
  return html`<${Tooltip}
    content=${modelTooltip([detail, hint].filter(Boolean).join(' · '), effort)}
    focusable
  >
    <span class="agent-label" tabindex="0">
      ${icon}<span class="agent-model truncate">${short}</span>
    </span>
  <//>`;
};

/**
 * The configured agent, or what stands in where nothing is configured.
 * @param {{agent:Agent}} props - Orchestrator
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
    accountId,
    agent.leaseNode ?? agent.nodeId,
    typeof reason === 'string' && reason,
  ]
    .filter(Boolean)
    .join(' · ');
  if (!labelled) {
    return html`<${Tooltip} key=${key} content=${modelTooltip(detail, effort)}>
      <span class="agent-icon" role="img" aria-label=${name} tabindex="0"
        >${icon}</span
      >
    <//>`;
  }
  if (model) {
    return html`<${Model}
      key=${key}
      provider=${provider}
      accountId=${accountId}
      model=${model}
      icon=${icon}
      detail=${modelTooltip(detail, effort)}
    />`;
  }
  return html`<${DefaultModel}
    key=${key}
    agent=${agent}
    icon=${icon}
    detail=${detail}
  />`;
};
