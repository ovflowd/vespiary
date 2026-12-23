import { html } from '../lib/html.mjs';
import { Tooltip } from './tooltip.mjs';

/** @import { Markup } from '../types.d.ts' */
/** @typedef {'verified' | 'builtIn' | 'listed'} Mark */

/** @type {Record<Mark, {label:string,detail?:string}>} */
const MARKS = {
  verified: {
    label: 'Verified source',
    detail:
      'Vespiary verified this version’s signature and checksum against a trusted hub key. This does not guarantee safety.',
  },
  builtIn: { label: 'Built into Vespiary' },
  listed: { label: 'In Vespiary’s own catalogue' },
};

/** @typedef {{status?:string,category?:string,registry?:boolean,mark?:Mark}} Entry */

/**
 * @param {Entry} item - Marketplace entry
 * @returns {Mark|undefined} What vouches for it: Vespiary, a hub's signature or nothing
 */
export const markOf = ({ status, category, registry, mark }) =>
  status === 'verified' &&
  ['skills', 'servers'].includes(category ?? '') &&
  !registry
    ? 'verified'
    : mark;

/**
 * The check mark behind the name of a marketplace entry. A card is one link,
 * so inside it the mark is part of the link's name, not a control.
 *
 * @param {{item:Entry,inLink?:boolean}} props - The entry, and whether its name is a link
 * @returns {Markup} The mark, which says the same in its tooltip, or nothing
 */
export const VerifiedMark = ({ item, inLink }) => {
  const kind = markOf(item);
  if (!kind) {
    return null;
  }
  const { label, detail = label } = MARKS[kind];
  const seal = html`<svg
    class="verified-mark"
    data-kind=${kind}
    viewBox="0 0 24 24"
    role=${inLink ? 'img' : undefined}
    aria-label=${inLink ? label : undefined}
    aria-hidden=${inLink ? undefined : 'true'}
  >
    <path
      stroke="none"
      d="M12 0 14.7 2 18 1.6 19.4 4.6 22.4 6 22 9.3 24 12 22 14.7 22.4 18 19.4 19.4 18 22.4 14.7 22 12 24 9.3 22 6 22.4 4.6 19.4 1.6 18 2 14.7 0 12 2 9.3 1.6 6 4.6 4.6 6 1.6 9.3 2Z"
    />
    <path
      fill="none"
      stroke-width="2.4"
      stroke-linecap="round"
      stroke-linejoin="round"
      d="m7 12 3.3 3.3L17 8.6"
    />
  </svg>`;
  return inLink
    ? html`<${Tooltip}
        content=${detail}
        description=${false}
        toggleOnClick=${false}
        >${seal}<//
      >`
    : html`<${Tooltip}
        content=${detail}
        description=${kind === 'verified' && detail}
      >
        <button type="button" class="ghost icon small" aria-label=${label}>
          ${seal}
        </button>
      <//>`;
};
