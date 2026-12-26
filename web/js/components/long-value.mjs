import { html } from '../lib/html.mjs';
import { CopyButton } from './buttons/copy-button.mjs';
import { TruncatedText } from './truncated-text.mjs';

/** @import { Markup } from '../types.d.ts' */

/** The most characters of a value's end that always stay in view. */
const TAIL_CHARS = 20;

/**
 * Where a long value splits into the start that may be cut and the end that
 * stays in view: its last path segment when that is short, else its last
 * characters.
 *
 * @param {string} value - A path, branch or other long value
 * @returns {[string, string]} The start and the end
 */
export const splitTail = value => {
  const slash = value.lastIndexOf('/', value.length - 2);
  const segment = slash === -1 ? value : value.slice(slash);
  const keep =
    segment.length <= TAIL_CHARS
      ? segment.length
      : Math.min(TAIL_CHARS / 2, value.length);

  return [value.slice(0, value.length - keep), value.slice(-keep)];
};

/**
 * Copies a selection inside the value without the line break the browser puts
 * between its start and its end, which are flex items.
 *
 * @param {ClipboardEvent} event - A copy from the value
 */
const copySelection = event => {
  const text = getSelection()?.toString();
  if (text && event.clipboardData) {
    event.preventDefault();
    event.clipboardData.setData('text/plain', text.replaceAll('\n', ''));
  }
};

/**
 * A path, branch or id on one line, cut in the middle when it does not fit so
 * its end stays in view, with the whole value in a tooltip and a button that
 * copies it. The text stays selectable, and a screen reader reads all of it.
 *
 * @param {{ value: string, label: string }} props - The value, and what it
 * is, for the copy button's name (`Copy worktree path`)
 * @returns {Markup} The value and its copy button
 */
export const LongValue = ({ value, label }) => {
  const [start, end] = splitTail(value);

  return html`<span class="long-value">
    <${TruncatedText} composite text=${value}>
      <span class="long-value-text" onCopy=${copySelection}>
        ${start ? html`<span class="long-value-start truncate">${start}</span>` : null}<span
          class="long-value-end truncate"
          >${end}</span
        >
      </span>
    <//>
    <${CopyButton}
      text=${value}
      compact=${true}
      label="Copy"
      name=${`Copy ${label}`}
    />
  </span>`;
};
