import { html } from '../../lib/html.mjs';
import { Icon } from '../icons.mjs';

/** @import { Markup } from '../../types.d.ts' */

/**
 * Placeholder of an empty list.
 *
 * @param {{ title: string, icon?: string, children?: Markup }} props - Headline and
 * explanation
 * @returns {Markup} The empty state
 */
export const Empty = ({ title, icon, children }) =>
  html`<div class="empty">
    ${icon && html`<${Icon} name=${icon} />`}<strong>${title}</strong>${children}
  </div>`;
