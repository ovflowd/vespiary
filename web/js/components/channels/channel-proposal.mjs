import { html } from '../../lib/html.mjs';
import { Entry, KeyValues } from '../key-values.mjs';

/** @import { Markup } from '../../types.d.ts' */
/** @typedef {{platform?:string, channel?:string, values?:Record<string,string|boolean>, current?:Record<string,string|boolean>, reason?:string}} Proposal */

/** What an agent may propose, in the order of the form. */
const FIELDS = [
  ['label', 'Label'],
  ['enabled', 'Enabled'],
  ['progress', 'Progress'],
  ['commands', 'Commands'],
  ['dm', 'Direct messages'],
];

/**
 * @param {string|boolean} value - A label or a switch
 * @returns {string} The value as shown in the comparison.
 */
const shown = value => {
  if (typeof value === 'boolean') {
    return value ? 'On' : 'Off';
  }
  return value || 'none';
};

/**
 * The values an agent proposes for a chat channel, beside the old ones for a
 * change, and its reason. The label and the reason are the agent's text, so
 * neither is Markdown: a link in them would look like Vespiary's own.
 *
 * @param {{ action: Proposal }} props - The proposal
 * @returns {Markup} The list
 */
export const ChannelProposal = ({
  action: { channel, values = {}, current, reason },
}) =>
  html`<${KeyValues} small>
    ${channel && html`<${Entry} term="Channel">${channel}<//>`}
    ${FIELDS.filter(([key]) => key in values && values[key] !== current?.[key]).map(([key, term]) => html`<${Entry} key=${key} term=${term}>${current ? `${shown(current[key])} → ` : ''}${shown(values[key])}<//>`)}
    <${Entry} term="Reason"><q>${reason}</q><//>
  <//>`;
