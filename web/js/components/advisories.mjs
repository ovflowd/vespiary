import {
  advisoriesOf,
  advisoryLink,
  fixableAdvisories,
  onlyDetailsMissing,
} from '../lib/advisories.mjs';
import { sentenceCase } from '../lib/format.mjs';
import { html } from '../lib/html.mjs';
import { countWords } from './count-label.mjs';
import { Icon } from './icons.mjs';
import { Badge } from './ui/badge.mjs';

/** @import { Markup, Tone } from '../types.d.ts' */

/** @type {Record<string, Tone>} */
const SEVERITY_TONES = {
  critical: 'danger',
  high: 'danger',
  medium: 'warn',
  low: 'neutral',
  negligible: 'neutral',
};

/**
 * What a component's advisories come to, for the badge's tooltip.
 *
 * @param {any[]} advisories - The advisories
 * @param {number} fixed - How many a newer version fixes
 * @returns {string} The sentence
 */
const badgeDetail = (advisories, fixed) => {
  const known = `${advisories.length} known ${countWords(advisories.length, 'advisory affects', 'advisories affect')} the installed version`;

  if (fixed === advisories.length) {
    return `${known}; a newer version fixes ${fixed === 1 ? 'it' : 'them'}.`;
  }

  return fixed > 0
    ? `${known}; a newer version fixes ${fixed}, the rest have no fix yet.`
    : `${known}; none has a fix yet.`;
};

/**
 * A number of advisories in words.
 *
 * @param {number} count - How many
 * @returns {string} Such as `21 advisories`
 */
const advisoryCount = count =>
  `${count} ${countWords(count, 'advisory', 'advisories')}`;

/**
 * One advisory on one line, as far as it fits: its id linked to its page,
 * its severity, the version that fixes it and its summary.
 *
 * @param {{ advisory: any }} props - The advisory
 * @returns {Markup} The list item
 */
const AdvisoryEntry = ({ advisory }) => {
  const link = advisoryLink(advisory);
  const score = typeof advisory.score === 'number' ? ` ${advisory.score}` : '';

  return html`<li>
    ${
      link
        ? html`<a
            href=${link}
            target="_blank"
            rel="noopener noreferrer"
            class="mono"
            >${advisory.id}</a
          >`
        : html`<span class="mono">${advisory.id}</span>`
    }
    ${
      advisory.severity
        ? html`<${Badge}
            tone=${SEVERITY_TONES[advisory.severity] ?? 'neutral'}
            plain
            >${sentenceCase(advisory.severity)}${score}<//
          >`
        : html`<span></span>`
    }
    <span class="muted"
      >${advisory.fixed ? `Fixed in ${advisory.fixed}` : 'No fix yet'}</span
    >
    <span class="advisory-summary"
      >${advisory.summary ?? ''}${advisory.aliases?.length ? html` <span class="muted">(${advisory.aliases.join(', ')})</span>` : null}</span
    >
  </li>`;
};

/**
 * The button beside a component's name that shows or hides its advisories:
 * how many affect the installed version, in danger when a newer version
 * fixes one. Nothing without any.
 *
 * @param
 * {{ item: any, open: boolean, controls: string, onToggle: () => void }}
 * props - The component, whether its advisories show, the id of what shows
 * them, and the toggle
 * @returns {Markup} The button, or nothing
 */
export const AdvisoryToggle = ({ item, open, controls, onToggle }) => {
  const advisories = advisoriesOf(item);
  if (advisories.length === 0) {
    return null;
  }

  const fixed = fixableAdvisories(item).length;

  return html`<button
    type="button"
    class=${`badge iconic advisory-toggle ${fixed > 0 ? 'danger' : 'neutral'}`}
    aria-expanded=${open ? 'true' : 'false'}
    aria-controls=${controls}
    onClick=${onToggle}
  >
    <${Icon} name="security" />${advisoryCount(advisories.length)}
  </button>`;
};

/**
 * A component's advisories as a row of their own under it, across every
 * column, so the list has the table's width: what they come to, then one
 * line each.
 *
 * @param {{ item: any, id: string, columns: number }} props - The component,
 * the row's id, and how many columns the table has
 * @returns {Markup} The row, or nothing without advisories
 */
export const AdvisoryRow = ({ item, id, columns }) => {
  const advisories = advisoriesOf(item);
  if (advisories.length === 0) {
    return null;
  }

  return html`<tr class="advisory-row" id=${id}>
    <td colspan=${columns}>
      <p class="muted small">
        ${badgeDetail(advisories, fixableAdvisories(item).length)}
      </p>
      <ul class="advisory-list small">
        ${advisories.map(
          advisory =>
            html`<${AdvisoryEntry} key=${advisory.id} advisory=${advisory} />`
        )}
      </ul>
    </td>
  </tr>`;
};

/**
 * Why a node's advisories could not be checked, when they could not; only
 * that some details are missing when the rest was read.
 *
 * @param {{ error: string | null, name?: string }} props - The reason, and
 * the node's name when several are listed
 * @returns {Markup} The line, or nothing
 */
export const AdvisoryCheckFailed = ({ error, name }) => {
  if (!error) {
    return null;
  }

  if (onlyDetailsMissing(error)) {
    return html`<p class="muted small">
      ${name ? `${name}: some` : 'Some'} security advisory details could not be
      read; they're listed by id and read again soon.
    </p>`;
  }

  return html`<p class="muted small">
    ${name ? `${name} couldn't` : "Couldn't"} check security advisories
    (${error}). The next check tries again.
  </p>`;
};
