import { classes, html } from '../../lib/html.mjs';
import { Icon } from '../icons.mjs';
import { Tooltip } from '../tooltip.mjs';

/** @import { ComponentProps } from 'preact' */
/** @import { Markup } from '../../types.d.ts' */

/**
 * A square control with a tooltip that defaults to its accessible name.
 * @param {Omit<ComponentProps<'button'>, 'class'> & {class?:string,label:string,icon?:string,bordered?:boolean,children?:Markup,tooltip?:Markup,description?:Markup,consumeEscape?:boolean,expanded?:boolean}} props - Icon and native button attributes
 * @returns {Markup} The button and its tooltip
 */
export const IconButton = ({
  label,
  icon,
  bordered,
  children,
  tooltip = label,
  description,
  consumeEscape,
  expanded,
  class: extra,
  ...button
}) =>
  html`<${Tooltip}
    content=${tooltip}
    description=${description}
    toggleOnClick=${false}
    consumeEscape=${consumeEscape}
  >
    <button
      type="button"
      ...${button}
      class=${classes('small icon', !bordered && 'ghost', extra)}
      aria-label=${label}
      aria-expanded=${expanded ?? button['aria-expanded']}
    >
      ${icon ? html`<${Icon} name=${icon} />` : children}
    </button>
  <//>`;
