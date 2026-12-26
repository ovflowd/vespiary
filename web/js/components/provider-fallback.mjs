import { providerLabel } from '../lib/format.mjs';
import { html } from '../lib/html.mjs';
import {
  fallbacksOf,
  USUAL_FALLBACKS,
} from '../lib/orchestrator-fallbacks.mjs';
import { CheckField } from './fields/check-field.mjs';

/** @import { Markup } from '../types.d.ts' */

/**
 * Whether an orchestrator moves to another provider during an outage. The
 * switch gives the usual order. One of its own comes from the CLI or the API,
 * and shows here until the switch is turned off.
 *
 * @param {{ target: any, onChange: (next: any) => void }} props - The edited
 * orchestrator and its change handler
 * @returns {Markup} The switch
 */
export const ProviderFallback = ({ target, onChange }) => {
  const { provider } = target;
  const chosen = fallbacksOf(target);
  const usual = USUAL_FALLBACKS.filter(id => id !== provider);
  const order = (chosen.length ? chosen : usual)
    .map(providerLabel)
    .join(', then ');
  const gate =
    provider === 'claude'
      ? ' Those providers run risky commands without asking first.'
      : '';

  /**
   * @param {boolean} on - Whether it may move
   * @returns {void} No return value.
   */
  const change = on =>
    onChange({ ...target, fallbacks: on ? USUAL_FALLBACKS : null });

  return html`<${CheckField}
    label="Move to another provider during an outage"
    hint=${`Tries ${order}, on accounts you added, and returns once ${providerLabel(provider)} works again. An account with an API key is billed per use.${gate}`}
    checked=${chosen.length > 0}
    onChange=${change}
  />`;
};
