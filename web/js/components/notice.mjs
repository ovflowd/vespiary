import { classes, html } from '../lib/html.mjs';

/** @import { Markup, NoticeTone } from '../types.d.ts' */

/**
 * A message in a tinted box: what went wrong, what changed, or what to know
 * before going on. `role` makes it a live region: `alert` for a problem that
 * needs attention now, `status` for news. Leave it out for a notice that is
 * part of the page, so screen readers read it in place instead of announcing
 * it again on every render.
 *
 * @param
 * {{ tone?: NoticeTone, title?: Markup, role?: 'alert' | 'status', class?: string, children?: Markup }}
 * props - Tone (`info` by default), a bold first line, the live region role,
 * extra classes and the body
 * @returns {Markup} The notice
 */
export const Notice = ({
  tone = 'info',
  title,
  role,
  class: extra,
  children,
}) =>
  html`<div
    class=${classes('notice', tone !== 'info' && tone, extra)}
    role=${role}
  >
    ${title ? html`<strong>${title}</strong>` : null}${children}
  </div>`;
