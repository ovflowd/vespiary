import { html } from '../lib/html.mjs';
import { Empty, PageHeader } from './ui.mjs';

/** @import { Markup } from '../types.d.ts' */

/**
 * What a page the signed-in person may not open shows instead, when a link
 * or bookmark leads there: its title, why, and who can change that. The
 * sidebar leaves such pages out.
 *
 * @param {{ title: string, person?: string | null }} props - The page's title,
 * and the signed-in person's name
 * @returns {Markup} The page
 */
export const NoAccess = ({ title, person }) =>
  html`<${PageHeader} title=${title} />
    <${Empty} title="You don’t have access to this page">
      <p>
        Only owners open it: they manage people, credentials, settings and
        security.
        ${person ? ` You’re signed in as ${person}, who is not an owner.` : null}
        An owner can change your roles on the People page.
      </p>
      <p><a href="#/">Back to the overview</a></p>
    <//>`;
