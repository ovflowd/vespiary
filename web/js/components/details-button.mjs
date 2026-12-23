import { classes, html } from '../lib/html.mjs';
import { Icon } from './icons.mjs';

/** @param {{expanded:boolean,controls:string,onClick:()=>void,of?:string,class?:string}} props - Disclosure control and what it opens */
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
