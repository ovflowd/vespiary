import {
  advisoriesOf,
  advisoryLink,
  fixableAdvisories,
  onlyDetailsMissing,
} from '../lib/advisories.mjs';
import { html } from '../lib/html.mjs';
import { Badge } from './ui.mjs';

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
  const known = `${advisories.length} known ${advisories.length === 1 ? 'advisory affects' : 'advisories affect'} the installed version`;

  if (fixed === advisories.length) {
    return `${known}; a newer version fixes ${fixed === 1 ? 'it' : 'them'}.`;
  }

  return fixed > 0
    ? `${known}; a newer version fixes ${fixed}, the rest have no fix yet.`
    : `${known}; none has a fix yet.`;
};

/**
 * A component's security badge: how many advisories affect its installed
 * version, in danger when a newer version fixes one. Nothing without any.
 *
 * @param {{ item: any }} props - The component
 * @returns {Markup} The badge, or nothing
 */
export const SecurityBadge = ({ item }) => {
  const advisories = advisoriesOf(item);

  if (advisories.length === 0) {
    return null;
  }

  const fixed = fixableAdvisories(item).length;

  return html`<${Badge}
    tone=${fixed > 0 ? 'danger' : 'neutral'}
    icon="security"
    detail=${badgeDetail(advisories, fixed)}
    >${advisories.length} security<//
  >`;
};

/**
 * One advisory: its id linked to its page, other names, severity, summary
 * and the version that fixes it.
 *
 * @param {{ advisory: any }} props - The advisory
 * @returns {Markup} The list item
 */
const AdvisoryEntry = ({ advisory }) => {
  const link = advisoryLink(advisory);
  const name = link
    ? html`<a href=${link} target="_blank" rel="noopener noreferrer"
        >${advisory.id}</a
      >`
    : html`<span>${advisory.id}</span>`;
  const score = typeof advisory.score === 'number' ? ` ${advisory.score}` : '';

  return html`<li>
    <strong>${name}</strong>
    ${advisory.aliases?.length ? html` <span class="muted small">${advisory.aliases.join(', ')}</span>` : null}
    ${
      advisory.severity
        ? html` <${Badge}
            tone=${SEVERITY_TONES[advisory.severity] ?? 'neutral'}
            plain
            >${advisory.severity}${score}<//
          >`
        : null
    }
    ${advisory.summary ? html`<div class="small">${advisory.summary}</div>` : null}
    <div class="muted small">
      ${advisory.fixed ? `Fixed in ${advisory.fixed}` : 'No fix yet'}
    </div>
  </li>`;
};

/**
 * A component's advisories, folded under a summary line that counts them.
 *
 * @param {{ item: any, open?: boolean }} props - The component, and whether
 * the list starts unfolded
 * @returns {Markup} The list, or nothing without advisories
 */
export const AdvisoryList = ({ item, open = false }) => {
  const advisories = advisoriesOf(item);

  if (advisories.length === 0) {
    return null;
  }

  return html`<details class="small" open=${open}>
    <summary>
      ${advisories.length === 1 ? 'Security advisory' : `Security advisories (${advisories.length})`}
    </summary>
    <ul class="stack">
      ${advisories.map(
        advisory =>
          html`<${AdvisoryEntry} key=${advisory.id} advisory=${advisory} />`
      )}
    </ul>
  </details>`;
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
