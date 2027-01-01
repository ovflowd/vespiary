import { plural } from '../lib/format.mjs';
import { html } from '../lib/html.mjs';
import { visibleName } from '../lib/visible-text.mjs';
import { Badge } from './ui/badge.mjs';

/** @import { Markup, Tone } from '../types.d.ts' */

/**
 * @typedef {object} ChangeLine
 * @property {string} [verb] - What happens to the path: `add`, `change`,
 * `delete` or `not written`; none where the list's heading says it
 * @property {string} path - The path
 * @property {string} [note] - Why, for a path left out
 */

const CHANGE_VERBS = { add: 'add', modify: 'change', delete: 'delete' };

/** The tone of each verb: a delete stands out, a skipped path recedes. */
const VERB_TONES = /** @type {Record<string, Tone>} */ ({
  add: 'ok',
  change: 'info',
  delete: 'danger',
});

/** Lines beyond which the list scrolls inside a box of its own. */
const SCROLL_AFTER = 10;

/**
 * A write back's whole change list as its approval words it, every delete
 * first, then what it left out: the approval lists only the first files, so
 * this is where an approver reads the rest.
 *
 * @param {{ changes: { path: string, action: string }[], skipped: { path: string, reason: string }[] }}
 * write - The write
 * @returns {ChangeLine[]} One line per path
 */
export const writeLines = write => [
  ...write.changes
    .filter(change => change.action === 'delete')
    .map(change => ({ verb: 'delete', path: change.path })),
  ...write.changes
    .filter(change => change.action !== 'delete')
    .map(change => ({
      verb:
        CHANGE_VERBS[
          /** @type {keyof typeof CHANGE_VERBS} */ (change.action)
        ] ?? change.action,
      path: change.path,
    })),
  ...write.skipped.map(entry => ({
    verb: 'not written',
    path: entry.path,
    note: entry.reason,
  })),
];

/**
 * Files and what happens to each, every one of them: the verb as a badge in
 * its tone, the path as code. A long list scrolls in a box of its own, which
 * is a named region that takes keyboard focus so it can be scrolled without a
 * mouse; the region then carries the name, so it is read once.
 *
 * @param {{ lines: ChangeLine[], label: string }} props - The lines, and the
 * accessible name of the list
 * @returns {Markup} The list
 */
export const ChangeList = ({ lines, label }) => {
  const name = `${label}: ${plural(lines.length, 'file')}`;
  const scrolls = lines.length > SCROLL_AFTER;
  const list = html`<ul
    class="change-list"
    aria-label=${scrolls ? undefined : name}
  >
    ${lines.map(
      line =>
        html`<li>
          ${line.verb && html`<${Badge} tone=${VERB_TONES[line.verb] ?? 'neutral'} plain=${true}>${line.verb}<//>${' '}`}<code>${visibleName(line.path)}</code>${line.note ? html`${' '}<span class="muted small">${line.note}</span>` : null}
        </li>`
    )}
  </ul>`;

  return scrolls
    ? html`<div
        class="change-scroll"
        role="region"
        aria-label=${name}
        tabindex="0"
      >
        ${list}
      </div>`
    : list;
};
