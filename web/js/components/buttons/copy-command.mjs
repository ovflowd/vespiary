import { html } from '../../lib/html.mjs';
import { useCopy } from '../../lib/use-copy.mjs';
import { Icon } from '../icons.mjs';
import { IconButton } from './icon-button.mjs';

/** @import { Markup } from '../../types.d.ts' */

/**
 * A command to copy, as an icon button that fits beside a badge in a table
 * cell. Its tooltip shows the command, so it is clear what lands on the
 * clipboard; screen readers hear `name` and then the command.
 *
 * @param {{ command: string, name: string }} props - The command, and the
 * button's accessible name, such as "Copy the install command for Ollama"
 * @returns {Markup} The button and its tooltip
 */
export const CopyCommand = ({ command, name }) => {
  const [copied, copy] = useCopy(command);

  return html`<${IconButton}
    label=${copied ? 'Copied' : name}
    class="copy-compact"
    description=${command}
    tooltip=${html`${copied ? 'Copied' : name}<br /><code>${command}</code>`}
    aria-live="polite"
    onClick=${copy}
    ><${Icon} name=${copied ? 'check' : 'copy'} /><span class="sr-only">
      ${copied ? 'Copied' : name}</span
    ><//
  >`;
};
