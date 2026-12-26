import { html } from '../lib/html.mjs';
import { usePrefixedId } from '../lib/use-prefixed-id.mjs';
import { Card } from './ui/card.mjs';

/** @import {Markup} from '../types.d.ts' */

/** @param {{title:string,description?:Markup,actions?:Markup,children:Markup}} props - Related preferences
 * @returns {Markup} Titled settings section */
export const PreferenceCard = ({ title, description, actions, children }) =>
  html` <${Card} title=${title} actions=${actions} class="preference-card">
    ${description && html`<p class="muted">${description}</p>`} ${children}
  <//>`;

/** @param {{label:string,description?:Markup,icon?:Markup,checked?:boolean,onToggle?:()=>void,children?:Markup}} props - One preference and its controls
 * @returns {Markup} Labelled setting with an optional switch */
export const PreferenceRow = ({
  label,
  description,
  icon,
  checked,
  onToggle,
  children,
}) => {
  const hint = usePrefixedId('preference');
  return html`<div class="preference-row">
    ${icon}
    <div class="preference-copy">
      <strong>${label}</strong>
      ${description && html`<div class="muted small" id=${hint}>${description}</div>`}
    </div>
    <div class="row">
      ${children && html`<div class="row preference-extra">${children}</div>`}
      ${onToggle && html`<button type="button" class="preference-switch" role="switch" aria-label=${label} aria-describedby=${description ? hint : undefined} aria-checked=${String(checked)} onClick=${onToggle}></button>`}
    </div>
  </div>`;
};
