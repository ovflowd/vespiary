import { html } from '../../lib/html.mjs';
import { Icon } from '../icons.mjs';
import { IconButton } from './icon-button.mjs';

/** @import { Markup } from '../../types.d.ts' */

/**
 * Shares the live announcement between compact clipboard controls.
 * @param {{label:string,copied:boolean,copy:()=>void,description?:string,tooltip?:Markup}} props - Clipboard state and optional tooltip content
 * @returns {Markup} The button
 */
export const CopyIconButton = ({ label, copied, copy, description, tooltip }) =>
  html`<${IconButton}
    class="copy-compact"
    label=${label}
    description=${description}
    tooltip=${tooltip}
    aria-live="polite"
    onClick=${copy}
    ><${Icon} name=${copied ? 'check' : 'copy'} /><span class="sr-only">
      ${label}</span
    ><//
  >`;
