import { classes, html } from '../lib/html.mjs';
import { usePrefixedId } from '../lib/use-prefixed-id.mjs';

/** @import { Markup } from '../types.d.ts' */

/**
 * One item of a list shown as cards (an approval, a person, a channel): an
 * article named by its heading, with a subtitle below the heading and badges
 * or a state beside it. Card is for the sections of a page; ItemCard is for
 * the things a section lists.
 *
 * @param
 * {{ rowId?:string, title: Markup, subtitle?: Markup, aside?: Markup, class?: string, children?: Markup }}
 * props - Heading, a muted line below it, what goes at the end of the heading
 * row, extra classes and the body
 * @returns {Markup} The card
 */
export const ItemCard = ({
  rowId,
  title,
  subtitle,
  aside,
  class: extra,
  children,
}) => {
  const headingId = usePrefixedId('item');
  const heading = html`<h3 id=${headingId}>${title}</h3>`;

  return html`<article
    class=${classes('card stack', extra)}
    data-row=${rowId}
    aria-labelledby=${headingId}
  >
    <div class="row between">
      ${subtitle ? html`<div>${heading}<span class="muted small">${subtitle}</span></div>` : heading}
      ${aside}
    </div>
    ${children}
  </article>`;
};
