import { useEffect, useState } from 'preact/hooks';

import { classes, html } from '../lib/html.mjs';
import { ActionButton } from './buttons.mjs';
import { Icon } from './icons.mjs';
import { Toggletip } from './tooltip.mjs';

/** @import { Markup } from '../types.d.ts' */

/**
 * Compact buttons side by side, right-aligned: the actions of a table row or
 * of one item.
 *
 * @param {{ children: Markup, overflow?: string }} props - Buttons and optional small-screen menu label
 * @returns {Markup} The button row
 */
export const RowActions = ({ children, overflow }) =>
  overflow
    ? html`<${CompactActions} name=${overflow}>${children}<//>`
    : html`<div class="row-actions control-row" data-size="small">
        ${children}
      </div>`;

/**
 * Keeps a single set of controls in the tab order at either width.
 * @param {{ children: Markup, name: string }} props - Buttons and menu name
 * @returns {Markup} Inline controls or their overflow panel
 */
const CompactActions = ({ children, name }) => {
  const [media] = useState(() => matchMedia('(max-width: 600px)'));
  const [small, setSmall] = useState(media.matches);
  useEffect(() => {
    /** Follows viewport changes. */
    const change = () => setSmall(media.matches);
    media.addEventListener('change', change);
    return () => media.removeEventListener('change', change);
  }, [media]);
  const actions = html`<div
    class="row-actions compact-actions control-row"
    data-size="small"
  >
    ${children}
  </div>`;
  return small
    ? html`<div class="row-actions control-row" data-size="small">
        <${Toggletip} label=${name} icon=${html`<${Icon} name="more" />`}
          >${actions}<//
        >
      </div>`
    : actions;
};

/**
 * An action with a short hint, optionally shown beside the icon.
 * @param {{label:string, icon:string, title:string, labelled?:boolean, primary?:boolean, opensDialog?:boolean, danger?:boolean, denied?:string|null, onClick:()=>unknown}} props - Action and presentation
 * @returns {Markup} The button
 */
export const RowAction = ({
  label,
  icon,
  title,
  labelled,
  primary,
  opensDialog,
  danger,
  denied,
  onClick,
}) =>
  html`<${ActionButton}
    class=${classes('small', !labelled && 'icon', primary && 'primary', !labelled && !primary && 'ghost', danger && 'destructive', danger && labelled && 'danger')}
    opensDialog=${opensDialog}
    label=${label}
    title=${title}
    denied=${denied}
    onClick=${onClick}
    ><${Icon} name=${icon} />${labelled ? title : null}<//
  >`;

/**
 * The last cell of a table row, holding its actions (see ACTIONS_COLUMN). The
 * cell shrinks to its buttons and never wraps them, so every row keeps one
 * height; the buttons sit in an inner box because a flex cell stops being a
 * table cell.
 *
 * @param {{ children: Markup, label?: string }} props - The buttons
 * @returns {Markup} The table cell
 */
export const ActionsCell = ({ children, label }) =>
  html`<td class="actions-cell" data-label=${label}>
    <div class="row-actions control-row" data-size="small">${children}</div>
  </td>`;
