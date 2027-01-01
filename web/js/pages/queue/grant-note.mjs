import { Icon } from '../../components/icons.mjs';
import { html } from '../../lib/html.mjs';

/** @import {Markup} from '../../types.d.ts' */

/** One line about the grant, inside its box.
 * @param {{title:string,tone?:string,role?:'status',children?:Markup}} props - What happened and what to do
 * @returns {Markup} The line */
export const GrantNote = ({ title, tone = 'info', role, children }) =>
  html`<p class="merge-note" data-tone=${tone} role=${role}>
    <${Icon} name=${{ ok: 'check', warn: 'alert' }[tone] ?? 'info'} />
    <span><strong>${title}</strong> ${children}</span>
  </p>`;
