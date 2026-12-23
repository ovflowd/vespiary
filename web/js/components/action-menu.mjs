import { html } from '../lib/html.mjs';
import { Icon } from './icons.mjs';
import { Toggletip } from './tooltip.mjs';

/** @import { Markup } from '../types.d.ts' */

/**
 * The actions of one item behind a small icon button: buttons and links, each
 * with an icon and its words, and what cannot be undone last.
 *
 * @param {{ label: string, icon?: string, children: Markup }} props - The
 * button's name, which says of what, its icon and the entries
 * @returns {Markup} The button and its menu
 */
export const ActionMenu = ({ label, icon = 'more', children }) =>
  html`<${Toggletip}
    label=${label}
    icon=${html`<${Icon} name=${icon} />`}
    closeOnSelect
    alignEnd
    >${children}<//
  >`;
