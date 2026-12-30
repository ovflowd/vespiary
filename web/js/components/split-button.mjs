import { classes, html } from '../lib/html.mjs';
import { ActionButton } from './buttons/action-button.mjs';
import { Icon } from './icons.mjs';
import { Toggletip } from './tooltip.mjs';

/** @import { Markup } from '../types.d.ts' */

/**
 * Joins a default action with a dropdown of related actions.
 * @param {{label:string, menuLabel:string, onClick:()=>unknown, children:Markup, menu:Markup, variant?:'primary'|'secondary'|'danger', small?:boolean, iconOnly?:boolean, title?:string, disabled?:boolean, menuDisabled?:boolean, denied?:string|null}} props - Action, options and presentation
 * @returns {Markup} The two buttons and their dropdown
 */
export const SplitButton = ({
  label,
  menuLabel,
  onClick,
  children,
  menu,
  variant = 'secondary',
  small,
  iconOnly,
  title,
  disabled,
  menuDisabled,
  denied,
}) => {
  const appearance = classes(
    variant !== 'secondary' && variant,
    iconOnly && variant === 'secondary' && 'ghost',
    small && 'small'
  );
  return html`<div class="split-button" role="group" aria-label=${label}>
    <${ActionButton}
      class=${classes('split-button-action', appearance, iconOnly && 'icon')}
      label=${label}
      title=${title}
      disabled=${disabled}
      denied=${denied}
      onClick=${onClick}
      >${children}<//
    >
    <${Toggletip}
      label=${menuLabel}
      triggerClass=${classes('split-button-toggle icon', appearance)}
      class="split-button-menu"
      alignEnd
      closeOnSelect
      disabled=${menuDisabled}
      icon=${html`<${Icon} name="down" />`}
      >${menu}<//
    >
  </div>`;
};
