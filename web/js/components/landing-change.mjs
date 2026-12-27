import { html } from '../lib/html.mjs';
import {
  CHANGE_ADVICE,
  COMPARE_ADVICE,
  compareCommand,
  FROM_ORCHESTRATOR,
  NO_CHANGE_PAGE,
  seeChange,
} from '../lib/landing-change.mjs';

/** @import { Commits, LandingChange as Change } from '../lib/landing-change.mjs' */
/** @import { Markup } from '../types.d.ts' */

/**
 * The link to a change on its Git host.
 *
 * @param {{ change: Change, compact?: boolean }} props - The host and page, and whether space is tight
 * @returns {Markup} The link, which opens in a new tab
 */
export const ChangeLink = ({ change, compact }) =>
  html`<a href=${change.url} target="_blank" rel="noopener noreferrer"
    >${compact ? `View on ${change.host}` : seeChange(change)}</a
  >`;

/**
 * Where whoever decides a landing can look at everything it adds: the host
 * shows the true content, while an agent can have written the text around it.
 *
 * @param {{ change?: Change | null, commits?: Commits, decided?: boolean }} props - The
 * page, null when no host shows the change, undefined when nothing lands, its
 * two commits, and whether the decision was made
 * @returns {Markup} The link with one line about it, or how to check the change
 * without one
 */
export const LandingChange = ({ change, commits, decided = false }) => {
  if (change === undefined || (decided && !change)) {
    return null;
  }
  const command = compareCommand(commits);

  return change
    ? html`<div class="landing-change">
        <${ChangeLink} change=${change} />
        ${!decided && html`<p class="small muted">${CHANGE_ADVICE}</p>`}
      </div>`
    : html`<div class="landing-change">
        <p>${NO_CHANGE_PAGE}</p>
        ${command && html`<p class="small muted">${COMPARE_ADVICE} <code>${command}</code></p>`}
      </div>`;
};

// Only these two marks are read: neither can pose as a link or as the card's own
// controls.
const PLAIN_MARKS = /(`[^`\n]+`|\*\*[^*\n]+\*\*)/;

/**
 * @param {string} text - The orchestrator's words
 * @returns {unknown[]} The words, with code and bold marked up
 */
const marked = text =>
  text
    .split(PLAIN_MARKS)
    .map((/** @type {string} */ part, /** @type {number} */ index) => {
      if (index % 2 === 0) {
        return part;
      }
      return part.startsWith('`')
        ? html`<code>${part.slice(1, -1)}</code>`
        : html`<strong>${part.slice(2, -2)}</strong>`;
    });

/**
 * Words of the orchestrator about a landing, as text apart from code and bold:
 * nothing in them becomes a link, an image or a heading.
 *
 * @param {{ text: string }} props - The text
 * @returns {Markup} The text under a label that says whose it is
 */
export const QuotedText = ({ text }) =>
  html`<div>
    <p class="eyebrow">${FROM_ORCHESTRATOR}</p>
    <p class="data-string">${marked(text)}</p>
  </div>`;
