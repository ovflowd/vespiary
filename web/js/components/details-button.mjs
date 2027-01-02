import { classes, html } from '../lib/html.mjs';
import { IconButton } from './buttons/icon-button.mjs';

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
  html`<${IconButton}
    label=${of ? `Details of ${of}` : 'Details'}
    tooltip="Details"
    class=${classes('details-button', extra)}
    expanded=${expanded}
    aria-controls=${controls}
    icon=${expanded ? 'up' : 'down'}
    onClick=${onClick}
  />`;
