import { html } from '../../lib/html.mjs';

/** @import { Markup } from '../../types.d.ts' */

/**
 * Page title with optional status, description and actions. All actions have
 * one height, on every page.
 * @param {{ title: string, badge?: Markup, description?: Markup, children?: Markup }} props - Header content
 * @returns {Markup} The page header
 */
export const PageHeader = ({ title, badge, description, children }) =>
  html`<header class="page-header">
    <div>
      <div class="row">
        <h1 id="page-title" tabindex="-1">${title}</h1>
        ${badge}
      </div>
      ${description ? html`<p>${description}</p>` : null}
    </div>
    ${children ? html`<div class="row control-row" data-size="medium">${children}</div>` : null}
  </header>`;
