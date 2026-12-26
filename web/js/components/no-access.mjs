import { html } from '../lib/html.mjs';
import { Empty } from './ui/empty.mjs';
import { PageHeader } from './ui/page-header.mjs';

/** @import { Markup } from '../types.d.ts' */

/**
 * Why the page is closed, by the reason `pageRefusal` gives.
 *
 * @param {{ reason: 'owner' | 'projects', person?: string | null }} props
 * - The reason, and the signed-in person's name
 * @returns {Markup} The explanation
 */
const Why = ({ reason, person }) =>
  reason === 'projects'
    ? html`<p>
        It covers every project, and your permissions only include some.
        ${person ? ` You’re signed in as ${person}.` : null} An owner can change
        your permissions on the People page.
      </p>`
    : html`<p>
        Only owners can open it. It manages people, credentials, settings and
        security.
        ${person ? ` You’re signed in as ${person}, who is not an owner.` : null}
        An owner can change your roles on the People page.
      </p>`;

/**
 * What a page the signed-in person may not open shows instead, when a link
 * or bookmark leads there: its title, why, and who can change that. The
 * sidebar leaves such pages out.
 *
 * @param
 * {{ title: string, person?: string | null, reason?: 'owner' | 'projects' }}
 * props - The page's title, the signed-in person's name, and why it is
 * closed: an owner's page (the default), or one of every project for someone
 * limited to some
 * @returns {Markup} The page
 */
export const NoAccess = ({ title, person, reason = 'owner' }) =>
  html`<${PageHeader} title=${title} />
    <${Empty} title="You don’t have access to this page">
      <${Why} reason=${reason} person=${person} />
      <p><a href="#/">Back to the overview</a></p>
    <//>`;
