import { classes, html } from '../lib/html.mjs';
import { CopyButton } from './buttons/copy-button.mjs';
import { Icon } from './icons.mjs';
import { Toggletip } from './tooltip.mjs';

/** @import { Markup } from '../types.d.ts' */

/**
 * The CLI commands that do what a page or card does, behind a small terminal
 * button for its header. The button opens a panel listing each command with
 * a copy button. A note says when to use a command, where only one of them
 * applies. Phones leave the button out, unless the commands are the only way.
 *
 * @param {{ commands: (string | { command: string, note: string })[], label?: string, hint?: string, onlyWay?: boolean }} props - The commands
 * @returns {Markup} The button and its panel
 */
export const CliCommands = ({
  commands,
  label = 'CLI commands',
  hint = 'From the CLI',
  onlyWay,
}) =>
  html`<${Toggletip}
    label=${label}
    icon=${html`<${Icon} name="terminal" />`}
    triggerClass=${classes('small icon ghost', !onlyWay && 'cli-button')}
    class="cli-commands"
  >
    <p class="muted small">${hint}</p>
    <ul>
      ${commands.map(item => {
        const { command, note } =
          typeof item === 'string' ? { command: item, note: null } : item;
        return html`<li key=${command}>
          ${note ? html`<p class="muted small">${note}</p>` : null}
          <code>${command}</code
          ><${CopyButton}
            text=${command}
            label="Copy"
            name=${`Copy ${command}`}
            compact
          />
        </li>`;
      })}
    </ul>
  <//>`;
