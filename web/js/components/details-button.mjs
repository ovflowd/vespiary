import { classes, html } from '../lib/html.mjs';
import { Icon } from './icons.mjs';

/** @param {{expanded:boolean,controls:string,onClick:()=>void,class?:string}} props - Disclosure control */
export const DetailsButton = ({ expanded, controls, onClick, class: extra }) =>
  html`<button
    type="button"
    class=${classes('small ghost details-button', extra)}
    aria-expanded=${expanded}
    aria-controls=${controls}
    onClick=${onClick}
  >
    Details <${Icon} name=${expanded ? 'up' : 'down'} />
  </button>`;
