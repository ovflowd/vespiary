import { html } from '../lib/html.mjs';
import { CopyButton } from './buttons.mjs';
import { Icon } from './icons.mjs';
import { Toggletip } from './tooltip.mjs';

/** @import { Markup } from '../types.d.ts' */

/**
 * The CLI commands that do what a page or card does, behind a small terminal
 * button for its header. The button opens a panel listing each command with
 * a copy button.
 *
 * @param {{ commands: string[], label?: string, hint?: string }} props - The commands
 * @returns {Markup} The button and its panel
 */
export const CliCommands = ({
  commands,
  label = 'CLI commands',
  hint = 'From the CLI',
}) =>
  html`<${Toggletip}
    label=${label}
    icon=${html`<${Icon} name="terminal" />`}
    class="cli-commands"
  >
    <p class="muted small">${hint}</p>
    <ul>
      ${commands.map(
        command =>
          html`<li key=${command}>
            <code>${command}</code
            ><${CopyButton}
              text=${command}
              label="Copy"
              name=${`Copy ${command}`}
              compact
            />
          </li>`
      )}
    </ul>
  <//>`;
