import { html } from '../../lib/html.mjs';
import { useCopy } from '../../lib/use-copy.mjs';
import { Icon } from '../icons.mjs';
import { IconButton } from './icon-button.mjs';

/** @import { Markup } from '../../types.d.ts' */

/**
 * Copies a text to the clipboard and says so for a moment. `name` is the
 * accessible name when several buttons share one short label, so a screen
 * reader hears which value each copies; it starts with the label, so a
 * spoken command for the visible text still works. `compact` shows only the
 * icon, with the label in a tooltip and as the name, for a value set in a
 * line of text.
 *
 * @param {{ text: string | (() => string), label?: string, name?: string, compact?: boolean }}
 * props - What to copy, the button text, the accessible name when the text
 * is not enough, and whether to show the icon alone
 * @returns {Markup} The button
 */
export const CopyButton = ({ text, label = 'Copy', name, compact }) => {
  const [copied, copy] = useCopy(text);

  if (compact) {
    return html`<${IconButton}
      class="copy-compact"
      label=${copied ? 'Copied' : (name ?? label)}
      aria-live="polite"
      onClick=${copy}
      ><${Icon} name=${copied ? 'check' : 'copy'} /><span class="sr-only">
        ${copied ? 'Copied' : (name ?? label)}</span
      ><//
    >`;
  }

  return html`<button
    type="button"
    class="small"
    onClick=${copy}
    aria-live="polite"
    aria-label=${name && !copied ? name : undefined}
  >
    <${Icon} name=${copied ? 'check' : 'copy'} />${copied ? 'Copied' : label}
  </button>`;
};
