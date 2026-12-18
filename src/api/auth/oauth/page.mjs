import { CONTENT_SECURITY_POLICY } from '../../constants.mjs';

/** @import { FastifyReply } from 'fastify' */

/**
 * The referrer policy of these pages. Not helmet's `no-referrer`: under it a
 * browser sends `Origin: null` with the consent form's POST, which the
 * same-origin check refuses (Fetch, "append a request `Origin` header").
 * `same-origin` keeps the Origin on that POST and still sends no referrer
 * to the client the answer redirects to.
 */
export const PAGE_REFERRER_POLICY = 'same-origin';

/** @type {Record<string, string>} */
const ENTITIES = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

/**
 * Escapes text for HTML content and attribute values.
 *
 * @param {unknown} value - The text
 * @returns {string} The escaped text
 */
export const escapeHtml = value =>
  String(value).replaceAll(/[&<>"']/g, char => ENTITIES[char] ?? char);

/**
 * The CSP source that allows a redirect URI: its origin, or the scheme of a
 * native app's private-use URI.
 *
 * @param {string | null} redirectUri - The redirect URI
 * @returns {string | null} The source, or null without a URI
 */
const sourceOf = redirectUri => {
  const url = redirectUri ? URL.parse(redirectUri) : null;

  if (!url) {
    return null;
  }

  return url.protocol === 'http:' || url.protocol === 'https:'
    ? url.origin
    : url.protocol;
};

/**
 * The dashboard's CSP with one more form target: the client a consent form
 * redirects to. Browsers apply `form-action` to the redirect after a form
 * is sent, so without it the approval would never reach the client.
 *
 * @param {string | null} redirectUri - Where the form's answer redirects
 * @returns {string} The `Content-Security-Policy` value
 */
const policyFor = redirectUri => {
  const target = sourceOf(redirectUri);

  return Object.entries(CONTENT_SECURITY_POLICY.directives)
    .map(([name, sources]) => {
      const directive = name.replaceAll(
        /[A-Z]/g,
        char => `-${char.toLowerCase()}`
      );
      const all =
        name === 'formAction' && target ? [...sources, target] : sources;

      return `${directive} ${all.join(' ')}`;
    })
    .join('; ');
};

/**
 * Sends a small page in the dashboard's look, never cached, with a referrer
 * policy its own form can be sent under.
 *
 * @param {FastifyReply} reply - The reply
 * @param {{ status: number, title: string, body: string,
 * redirectUri?: string | null }} page - The status, title, inner HTML and
 * the client a form on it redirects to
 * @returns {FastifyReply} The sent reply
 */
export const sendPage = (reply, { status, title, body, redirectUri = null }) =>
  reply
    .status(status)
    .header('content-type', 'text/html; charset=utf-8')
    .header('cache-control', 'no-store')
    .header('content-security-policy', policyFor(redirectUri))
    .header('referrer-policy', PAGE_REFERRER_POLICY).send(`<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="color-scheme" content="light dark" />
    <meta name="referrer" content="${PAGE_REFERRER_POLICY}" />
    <title>${escapeHtml(title)} · Vespiary</title>
    <link rel="icon" href="/ui/favicon.svg" type="image/svg+xml" />
    <link rel="stylesheet" href="/ui/css/app.css" />
  </head>
  <body>
    <main class="auth-page" id="main">
      <section class="card auth-card" aria-labelledby="auth-title">
        <span class="brand"><img src="/ui/favicon.svg" alt="" />Vespiary</span>
        <h1 id="auth-title">${escapeHtml(title)}</h1>
        ${body}
      </section>
    </main>
  </body>
</html>
`);

/**
 * Sends an error page: for requests that cannot go back to the client.
 *
 * @param {FastifyReply} reply - The reply
 * @param {number} status - The HTTP status
 * @param {string} message - What went wrong and what to do
 * @returns {FastifyReply} The sent reply
 */
export const sendError = (reply, status, message) =>
  sendPage(reply, {
    status,
    title: 'Cannot connect',
    body: `<p>${escapeHtml(message)}</p>`,
  });
