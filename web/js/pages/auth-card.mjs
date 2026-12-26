import { useEffect } from 'preact/hooks';

import { html } from '../lib/html.mjs';
import { authState } from '../lib/session.mjs';

/** @import { Markup } from '../types.d.ts' */

/**
 * Sets the browser title on signed-out routes.
 * @param {string} title - Current page heading
 */
const useAuthTitle = title => {
  useEffect(() => {
    document.title = `${title} · Vespiary`;
  }, [title]);
};

/**
 * The card every signed-out page is laid out in; also sets the document title.
 *
 * @param {{ title: string, children: Markup }} props - Heading and content
 * @returns {Markup} The page
 */
export const AuthCard = ({ title, children }) => {
  const instance = authState.value?.instance.name;
  useAuthTitle(title);

  return html`<main class="auth-page" id="main">
    <section class="card auth-card" aria-labelledby="auth-title">
      <span class="brand"
        ><img
          src="/ui/favicon.svg"
          alt=""
        />Vespiary${instance && instance !== 'vespiary' ? html` <small>${instance}</small>` : null}</span
      >
      <h1 id="auth-title">${title}</h1>
      ${children}
    </section>
  </main>`;
};
