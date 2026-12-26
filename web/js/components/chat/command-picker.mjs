import { useState } from 'preact/hooks';

import { matchCommands } from '../../lib/chat/commands.mjs';
import { plural } from '../../lib/format.mjs';
import { classes, html } from '../../lib/html.mjs';
import { wrapIndex } from '../selection-index.mjs';

/** @import {ChatCommand, Markup} from '../../types.d.ts' */

/**
 * The command suggestions of the text box: open while the text is a slash
 * and the start of a command, moved with the arrow keys, taken with Enter or
 * Tab, closed with Escape.
 *
 * @param {string} text - The text box's text
 * @param {ChatCommand[]} commands - The commands
 * @param {(text: string) => void} setText - Sets the text
 * @returns {{ matches: ChatCommand[], active: number, pick: (command: ChatCommand) => void, onKey: (event: KeyboardEvent) => boolean, reset: () => void }}
 * The suggestions, and what handles a key (true when it took it)
 */
export const useCommandPicker = (text, commands, setText) => {
  const [active, setActive] = useState(0);
  const [dismissed, setDismissed] = useState(false);
  const matches = dismissed ? [] : matchCommands(text, commands);

  /** @param {ChatCommand} command - The command to put in the text box */
  const pick = command => {
    setText(`/${command.name} `);
    setActive(0);
  };

  /**
   * Handles a key while suggestions show.
   *
   * @param {KeyboardEvent} event - The key
   * @returns {boolean} True when it was the picker's
   */
  const onKey = event => {
    if (matches.length === 0) {
      return false;
    }

    const { key } = event;

    if (key === 'ArrowDown' || key === 'ArrowUp') {
      const step = key === 'ArrowDown' ? 1 : -1;
      setActive(wrapIndex(active, step, matches.length));
    } else if (key === 'Tab' || key === 'Enter') {
      pick(matches[active] ?? /** @type {ChatCommand} */ (matches[0]));
    } else if (key === 'Escape') {
      event.stopPropagation();
      setDismissed(true);
    } else {
      return false;
    }

    event.preventDefault();

    return true;
  };

  /**
   * Opens the suggestions again after typing.
   *
   * @returns {void}
   */
  const reset = () => {
    setDismissed(false);
    setActive(0);
  };

  return { matches, active, pick, onKey, reset };
};

/**
 * The highlighted command, for the screen reader: a text box cannot be a
 * combobox, so its active option is not read out by itself.
 *
 * @param {{ matches: ChatCommand[], active: number }} picker - The
 * suggestions
 * @returns {string} What to announce, empty while none show
 */
export const commandNotice = ({ matches, active }) => {
  const command = matches[active];

  return command
    ? `${plural(matches.length, 'command')}. ${command.usage}: ${command.help}`
    : '';
};
/**
 * The suggestions for a command being typed.
 *
 * @param
 * {{ id: string, matches: ChatCommand[], active: number, onPick: (command: ChatCommand) => void }}
 * props - The list's id, the matching commands, the highlighted one and what
 * picks one
 * @returns {Markup} The list box
 */
export const CommandList = ({ id, matches, active, onPick }) =>
  html`<ul class="chat-commands" id=${id} role="listbox" aria-label="Commands">
    ${matches.map(
      (command, index) =>
        html`<li
          id=${`${id}-${index}`}
          role="option"
          aria-selected=${index === active}
          class=${classes(index === active && 'active')}
          onMouseDown=${(/** @type {MouseEvent} */ event) => {
            event.preventDefault();
            onPick(command);
          }}
        >
          <code>${command.usage}</code>
          <span class="muted small">${command.help}</span>
        </li>`
    )}
  </ul>`;
