import { html } from '../../lib/html.mjs';
import { Tooltip } from '../tooltip.mjs';

/** @import { Markup } from '../../types.d.ts' */

/**
 * A button for something the signed-in person may not do: it stays in the
 * tab order, unlike a disabled one, so the keyboard reaches its tooltip, which
 * says why.
 *
 * @param
 * {{ reason: string, children: Markup, class?: string, label?: string }}
 * props - Why it is refused, the content, classes and accessible label
 * @returns {Markup} The button and its tooltip
 */
export const DeniedButton = ({ reason, children, class: className, label }) =>
  html`<${Tooltip} content=${reason}>
    <button
      type="button"
      class=${className}
      aria-label=${label}
      aria-disabled="true"
    >
      ${children}
    </button>
  <//>`;
