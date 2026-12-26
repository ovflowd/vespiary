import { html } from '../../lib/html.mjs';
import { Icon } from '../icons.mjs';
import { ActionButton } from './action-button.mjs';

/** @import { Markup } from '../../types.d.ts' */
/** An icon action with a matching tooltip and accessible name.
 * @param {{icon:string,label:string,onClick:()=>unknown}} props - Action and label
 * @returns {Markup} Markup for the action button.
 */
export const IconActionButton = ({ icon, label, onClick }) =>
  html`<${ActionButton}
    class="small icon ghost"
    label=${label}
    onClick=${onClick}
    ><${Icon} name=${icon}
  /><//>`;
