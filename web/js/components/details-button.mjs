import { classes, html } from '../lib/html.mjs';
import { Icon } from './icons.mjs';

/** @import { Markup } from '../types.d.ts' */
/**
 * @param {{expanded:boolean,controls:string,onClick:()=>void,of?:string,class?:string}} props - Disclosure control and what it opens
 * @returns {Markup} Markup for the details button.
 */
export const DetailsButton = ({
  expanded,
  controls,
  onClick,
  of,
  class: extra,
}) =>
  html`<button
    type="button"
    aria-label=${of && `Details of ${of}`}
    class=${classes('small ghost details-button', extra)}
    aria-expanded=${expanded}
    aria-controls=${controls}
    onClick=${onClick}
  >
    Details <${Icon} name=${expanded ? 'up' : 'down'} />
  </button>`;
