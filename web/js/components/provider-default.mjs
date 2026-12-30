import { providerLabel } from '../lib/format.mjs';
import { html } from '../lib/html.mjs';
import {
  clearable,
  clearProviderDefault,
  savedDefault,
  saveProviderDefault,
} from '../lib/provider-default.mjs';
import { mayEverywhere } from '../lib/rights.mjs';
import { usePrefixedId } from '../lib/use-prefixed-id.mjs';

/** @import {Markup} from '../types.d.ts' */
/** @import {Catalogue} from '../lib/model-choices.mjs' */

/** Providers without a CLI that would choose a model by itself. */
const NEEDS_A_MODEL = new Set(['mlx', 'ollama', 'perplexity']);

/**
 * @param {string} provider - Provider id
 * @param {Catalogue} known - Its defaults
 * @returns {string} What clearing its default comes to
 */
const clearLabel = (provider, known) =>
  NEEDS_A_MODEL.has(provider) ||
  known.defaults?.swarm?.model ||
  known.defaults?.swarm?.effort
    ? 'Clear provider default'
    : `Let ${providerLabel(provider)} choose`;

/**
 * @param {Catalogue} known - The provider's defaults
 * @param {string} effort - The level chosen in the picker
 * @returns {string} The swarm's level, where it beats the one saved or chosen
 */
const swarmFirst = (known, effort) => {
  const level = known.defaults?.swarm?.effort;
  const own = effort || savedDefault(known).effort;

  return level && own && own !== level ? level : '';
};

/** @typedef {(action:()=>Promise<void>,message:string)=>void} Run */

/**
 * @param {{provider:string,known:Catalogue,value:string,effort:string,disabled:boolean,run:Run}} props - What the picker has chosen
 * @returns {Markup|false} The button that saves it, else that the chosen model
 * is saved. A level alone is already named on its line.
 */
const saveControl = ({ provider, known, value, effort, disabled, run }) => {
  if (!value && !effort) {
    return false;
  }
  const saved = savedDefault(known);
  const differs =
    (value && value !== saved.model) || (effort && effort !== saved.effort);
  if (!differs) {
    return Boolean(value) && html`<small>This is the provider default</small>`;
  }
  const message = `Saved as the ${providerLabel(provider)} default.`;
  return html`<button
    type="button"
    class="small"
    disabled=${disabled}
    onClick=${() => run(() => saveProviderDefault(provider, { model: value, effort }), message)}
  >
    Make provider default
  </button>`;
};

/**
 * Saves the choice of a picker for every run of its provider that chooses
 * nothing, or takes a saved one back. Only owners and admins of every project may.
 *
 * @param {{provider:string,known?:Catalogue|null,editingDefault?:boolean,value:string,effort:string,disabled:boolean,run:Run}} props - The provider, its
 * defaults, what the picker has chosen and how it saves
 * @returns {Markup|null} Nothing when there is nothing to save or take back
 */
export const ProviderDefault = props => {
  const { provider, known, value, effort, disabled, run } = props;
  const note = usePrefixedId('others');
  if (!mayEverywhere('manage') || !provider || !known) {
    return null;
  }
  const owned = clearable(provider, known);
  if (!value && !effort && !owned) {
    return null;
  }
  // The list after its first model goes with it, so say so.
  const others = owned && (known.preferredModels?.length ?? 0) > 1;
  const first = swarmFirst(known, effort);
  return html`<div class="model-own">
    ${saveControl({ ...props, known })}
    ${
      owned &&
      html`<button
        type="button"
        class="small"
        disabled=${disabled}
        aria-describedby=${others ? note : undefined}
        onClick=${() => run(() => clearProviderDefault(provider), 'Provider default cleared.')}
      >
        ${props.editingDefault ? 'Clear provider default' : clearLabel(provider, known)}
      </button>`
    }
    ${others && html`<small id=${note}>This also empties the preferred models.</small>`}
    ${first && html`<small>Swarm settings set ${first}, which comes first.</small>`}
  </div>`;
};
