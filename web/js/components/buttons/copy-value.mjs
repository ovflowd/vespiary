import { html } from '../../lib/html.mjs';
import { safeHref } from '../markdown/urls.mjs';
import { TruncatedText } from '../truncated-text.mjs';
import { CopyButton } from './copy-button.mjs';

/** @import { Markup } from '../../types.d.ts' */

/**
 * A value to copy (a command, a code, a link) with a copy button beside it.
 * `link` shows a URL as a link that opens in a new tab, without handing the
 * page a window reference or this page's address; one `safeHref` refuses,
 * such as a URL that would run script, stays plain text.
 *
 * @param
 * {{ value: string, label?: string, name?: string, link?: boolean }}
 * props - The value, the button text, its accessible name when the text is
 * not enough, and whether the value is a link
 * @returns {Markup} The value and its button
 */
export const CopyValue = ({ value, label = 'Copy', name, link }) => {
  const target = link ? safeHref(value ?? '') : null;

  return html`<div class="secret-once">
    ${
      target
        ? html`<${TruncatedText} text=${value}
            ><a
              class="mono"
              href=${target}
              target="_blank"
              rel="noopener noreferrer"
              >${value}</a
            ><//
          >`
        : html`<${TruncatedText} text=${value}><code>${value}</code><//>`
    }<${CopyButton} text=${value} label=${label} name=${name} />
  </div>`;
};
