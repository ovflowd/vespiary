import { classes, html } from '../lib/html.mjs';
import { kindInfo } from '../lib/integration-kinds.mjs';
import { SIMPLE_ICONS } from '../vendor/simple-icons/icons.mjs';
import { Icon } from './icons.mjs';

/** @import { Markup } from '../types.d.ts' */

/**
 * The icon of a kind of integration: its brand mark from Simple Icons, or one
 * of the dashboard's own icons when it has none, on a tile. Monochrome in the
 * text colour, and decorative: the name beside it says what it is. `small`
 * fits it on a line of text, such as a table row or a list item.
 *
 * @param {{ kind: string, group?: string, size?: 'small' }} props - The kind,
 * its group for a kind the dashboard does not know, and the size
 * @returns {Markup} The icon
 */
export const IntegrationIcon = ({ kind, group, size }) => {
  const info = kindInfo(kind, group);
  const mark = info.brand ? SIMPLE_ICONS[info.brand] : undefined;

  return html`<span
    class=${classes('integration-icon', size)}
    data-provider-icon=${info.group === 'agent' ? (info.icon ?? 'brand') : undefined}
    aria-hidden="true"
  >
    ${
      mark
        ? html`<svg class="brand-icon" viewBox="0 0 24 24" focusable="false">
            <path d=${mark.path} />
          </svg>`
        : html`<${Icon} name=${info.icon ?? 'integrations'} />`
    }
  </span>`;
};
