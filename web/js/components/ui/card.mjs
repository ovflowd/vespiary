import { classes, html } from '../../lib/html.mjs';
import { usePrefixedId } from '../../lib/use-prefixed-id.mjs';

/** @import { Markup } from '../../types.d.ts' */

/**
 * A titled section of a page.
 *
 * @param
 * {{ title?: Markup, label?: string, actions?: Markup, children?: Markup, flush?: boolean, focusable?: boolean, id?: string, class?: string }}
 * props - Heading, the accessible name of a card without one, header actions,
 * body, `flush` for edge-to-edge content and `focusable` for keyboard scrolling
 * @returns {Markup} The card
 */
export const Card = ({
  title,
  label,
  actions,
  children,
  flush,
  focusable,
  id,
  class: extra,
}) => {
  const headingId = usePrefixedId('card');

  return html`<section
    class=${classes('card', flush && 'flush', extra)}
    id=${id}
    tabindex=${focusable ? 0 : undefined}
    aria-labelledby=${title ? headingId : undefined}
    aria-label=${title ? undefined : label}
  >
    ${
      title || actions
        ? html`<header>
            ${title ? html`<h2 id=${headingId}>${title}</h2>` : html`<span></span>`}
            ${actions ? html`<div class="row control-row" data-size="small">${actions}</div>` : null}
          </header>`
        : null
    }
    ${children}
  </section>`;
};
