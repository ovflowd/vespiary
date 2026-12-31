import { counted, isConfirmed } from '#access/sensitive.mjs';
import { DEFAULT_CONFIRM_MINUTES } from '#config/constants.mjs';
import { randomToken } from '#core/ids.mjs';
import { TOKEN_PERMISSIONS } from '#services/constants.mjs';

import { PAGE_KEY_HEADER } from '../../constants.mjs';
import { matchesKey, sessionIdOf } from '../guard.mjs';
import { ACTION_TEXT, hasAction, isInNoGroup } from '../rights.mjs';
import { isProjectLimited } from '../scope/visibility.mjs';
import {
  CODE_TTL_MS,
  LOOPBACK_HOSTS,
  OAUTH_ROLES,
  REQUEST_TTL_MS,
} from './constants.mjs';
import { authorizeQuery, consentForm, readParams } from './forms.mjs';
import { escapeHtml, sendError, sendPage } from './page.mjs';
import { issuerOf, resourceOf } from './site.mjs';

/** @import { FastifyReply, FastifyRequest } from 'fastify' */
/** @import { Auth } from '#api/types.d.ts' */
/** @import { TokenPermission } from '#services/types.d.ts' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { AuthorizeQuery } from './forms.mjs' */
/** @import { OAuthStore } from './store.mjs' */
/** @import { OAuthClient, PendingRequest } from './types.d.ts' */

/** @typedef {{ ctx: ModuleContext, store: OAuthStore }} ConsentDeps */

/**
 * What an answer without the dashboard page's key is told: the browser holds
 * a session cookie, but not what the dashboard keeps beside it.
 */
const SIGN_IN_AGAIN =
  'Sign in to the dashboard in this browser again, then start again from the application.';

/** What the person is told when a consent answer finds no request. */
const EXPIRED =
  'This page expired or was answered already: start again from the application.';

/**
 * What someone signed in with a passkey of no person is told: such a passkey,
 * stored by a cluster member on an older version, reads only, and a grant
 * must name who approved it so it can follow them.
 */
const NO_PERSON =
  'This passkey belongs to nobody on People, so it cannot connect an MCP client: ask an owner to move it to you (vespiary auth move).';

/**
 * Why a dashboard session may not connect an MCP client, or null when it
 * may.
 *
 * @param {Auth} auth - The signed-in session
 * @returns {string | null} What to tell them
 */
const consentRefusal = auth => {
  if (!auth.personId) {
    return NO_PERSON;
  }

  return isInNoGroup(auth) ? 'Join a group before connecting a client.' : null;
};

/** Permissions available on both the consent page and its submission.
 * @param {Auth} auth - Current session
 * @returns {TokenPermission[]} The available boxes
 */
const offeredTo = auth =>
  TOKEN_PERMISSIONS.filter(action =>
    action === 'owner' ? auth.role === 'admin' : hasAction(auth, action)
  );

const labels = {
  ...ACTION_TEXT,
  approve: 'deny approvals',
  owner:
    'use all your owner permissions except approvals and actions requiring a passkey',
};

/**
 * Whether a redirect URI is one the client registered. A loopback `http:`
 * URI matches on any port, since a native client listens on a port of its
 * choosing each time it signs in (RFC 8252 §7.3).
 *
 * @param {string} registered - A URI the client registered
 * @param {string} named - The `redirect_uri` parameter
 * @returns {boolean} True when they match
 */
const sameRedirect = (registered, named) => {
  if (registered === named) {
    return true;
  }

  const ours = URL.parse(registered);
  const theirs = URL.parse(named);

  if (
    !ours ||
    !theirs ||
    ours.protocol !== 'http:' ||
    !LOOPBACK_HOSTS.has(ours.hostname)
  ) {
    return false;
  }

  theirs.port = ours.port;

  return theirs.href === ours.href;
};

/**
 * The redirect URI of a request: the one named, when the client registered
 * it, or the only one it registered.
 *
 * @param {OAuthClient} client - The client
 * @param {string | undefined} named - The `redirect_uri` parameter
 * @returns {string | null} The URI, or null when it is not the client's
 */
const redirectUriOf = (client, named) => {
  if (named === undefined) {
    return client.redirectUris.length === 1
      ? (client.redirectUris[0] ?? null)
      : null;
  }

  return client.redirectUris.some(uri => sameRedirect(uri, named))
    ? named
    : null;
};

/**
 * Sends the browser back to the client with the answer (RFC 6749 §4.1.2),
 * naming the issuer (RFC 9207).
 *
 * @param {FastifyReply} reply - The reply
 * @param {string} redirectUri - The client's redirect URI
 * @param {Record<string, string | null | undefined>} params - The answer
 * @returns {FastifyReply} The sent reply
 */
const redirectBack = (reply, redirectUri, params) => {
  const url = new URL(redirectUri);

  for (const [name, value] of Object.entries(params)) {
    if (value !== null && value !== undefined) {
      url.searchParams.set(name, value);
    }
  }

  return reply.header('cache-control', 'no-store').redirect(url.href, 302);
};

/**
 * The page for a browser without a dashboard session: sign in, then come
 * back. A link from another site does not carry the session cookie
 * (SameSite=Strict), so Continue, a link on this site, is what does.
 *
 * @param {FastifyReply} reply - The reply
 * @param {{ client: OAuthClient, again: string }} page - The client and
 * this page's own URL
 * @returns {FastifyReply} The sent reply
 */
const signInPage = (reply, { client, again }) =>
  sendPage(reply, {
    status: 200,
    title: `Connect ${client.name}`,
    body: `<p><strong>${escapeHtml(client.name)}</strong> asks to use this Vespiary. Only someone signed in to its
dashboard can allow that.</p>
<ol>
  <li><a href="/" target="_blank" rel="noopener">Open the dashboard</a> in this browser and sign in with your passkey.</li>
  <li>Come back to this page and press Continue.</li>
</ol>
<p><a class="button primary" href="${escapeHtml(again)}">Continue</a></p>`,
  });

/**
 * What a session whose passkey was used too long ago is told: a client keeps
 * its access, so connecting one is a sensitive action
 * (`src/access/sensitive.mjs`), and only the dashboard can ask for the
 * passkey.
 *
 * @param {FastifyReply} reply - The reply
 * @param {{ auth: Auth, name: string, next: string, link?: string }} page - Who
 * asks, what for access, the step after the passkey, and the page that
 * continues, if any
 * @returns {FastifyReply} The sent reply
 */
const confirmPage = (reply, { auth, name, next, link }) =>
  sendPage(reply, {
    status: 200,
    title: 'Confirm with your passkey',
    body: `<p>To connect <strong>${escapeHtml(name)}</strong>, use your passkey first. You used it more than ${counted(auth.confirmationMinutes ?? DEFAULT_CONFIRM_MINUTES, 'minute')} ago.</p>
<ol>
  <li><a href="/#/confirm" target="_blank" rel="noopener">Open the dashboard</a> and confirm there.</li>
  <li>${escapeHtml(next)}</li>
</ol>${link ? `\n<p><a class="button primary" href="${escapeHtml(link)}">Continue</a></p>` : ''}`,
  });

/**
 * @param {PendingRequest} pending - What was offered
 * @param {Auth} auth - Current session
 * @returns {boolean} Whether a role-only form would expose other projects
 */
const legacyLimited = (pending, auth) =>
  !pending.offered && isProjectLimited(auth);

/**
 * The consent form: who asks, where the answer goes, and which permissions to give.
 *
 * @param {FastifyReply} reply - The reply
 * @param
 * {{ client: OAuthClient, id: string, pending: PendingRequest }}
 * page - The client, the request id, the request and its permissions
 * @returns {FastifyReply} The sent reply
 */
const consentPage = (reply, { client, id, pending }) => {
  const target = URL.parse(pending.redirectUri);
  const destination = target?.host || target?.protocol || pending.redirectUri;
  const boxes = pending.offered
    ?.map(
      action =>
        `<label><input type="checkbox" name="allow_${action}" /> ${escapeHtml(labels[action])}</label>`
    )
    .join('\n');

  return sendPage(reply, {
    status: 200,
    title: `Connect ${client.name}?`,
    redirectUri: pending.redirectUri,
    body: `<p><strong>${escapeHtml(client.name)}</strong> wants to use Vespiary's MCP server at
<code>${escapeHtml(pending.resource)}</code> on your behalf. Once you approve, your browser goes back to
<strong>${escapeHtml(destination)}</strong>.</p>
<form method="post" action="/oauth/authorize">
  <input type="hidden" name="request" value="${escapeHtml(id)}" />
  <input type="hidden" name="page_key" />
  <script type="module" src="/ui/js/consent-key.mjs"></script>
  <fieldset>
    <legend>What it may do</legend>
    <p>The client can read what you can read. Tick any extra permissions it needs.
    Your current roles and projects always apply. No client can approve anything.</p>
    ${boxes}
  </fieldset>
  <p>Client <code>${escapeHtml(client.id)}</code>. Remove it, and every token it holds, with
  <code>vespiary mcp clients rm ${escapeHtml(client.id)}</code>.</p>
  <p>
    <button class="button primary" type="submit" name="decision" value="approve">Approve</button>
    <button class="button" type="submit" name="decision" value="deny">Deny</button>
  </p>
</form>`,
  });
};

/**
 * The client an authorization request names and where its answer goes, or
 * why the answer cannot go back to it.
 *
 * @param {OAuthStore} store - The store
 * @param {AuthorizeQuery} query - The request
 * @returns {Promise<{ client: OAuthClient, redirectUri: string } | { error: string }>}
 * The client and redirect URI, or what to tell the person
 */
const targetOf = async (store, query) => {
  const client = await store.getClient(query.client_id ?? '');

  if (!client) {
    return {
      error:
        'This link names an application Vespiary does not know: start again from it.',
    };
  }

  const redirectUri = redirectUriOf(client, query.redirect_uri);

  if (!redirectUri) {
    return {
      error: `The return address is not one ${client.name} registered: start again from it.`,
    };
  }

  return { client, redirectUri };
};

/**
 * Shows the consent form for a checked request to a session whose passkey was
 * used lately, or sends its person to use it first.
 *
 * @param {ConsentDeps} deps - The module context and the store
 * @param {FastifyRequest} request - The request, of a dashboard session
 * @param {FastifyReply} reply - The reply
 * @param {Pick<PendingRequest, 'redirectUri' | 'state' | 'codeChallenge' | 'resource'> & { client: OAuthClient }} asked
 * - What the client asked for
 * @returns {Promise<FastifyReply>} The sent reply
 */
const askConsent = async (
  { ctx, store },
  request,
  reply,
  { client, ...asked }
) => {
  const auth = /** @type {Auth & { sessionKey: string }} */ (request.auth);

  if (!isConfirmed(auth, ctx.clock.now())) {
    return confirmPage(reply, {
      auth,
      name: client.name,
      next: 'Come back to this page and press Continue.',
      link: request.url,
    });
  }

  const id = randomToken(18);

  /** @type {PendingRequest} */
  const pending = {
    ...asked,
    clientId: client.id,
    role: 'observer',
    offered: offeredTo(auth),
    sessionKey: auth.sessionKey,
    expiresAt: ctx.clock.now() + REQUEST_TTL_MS,
  };

  await store.putRequest(id, pending);

  return consentPage(reply, { client, id, pending });
};

/**
 * `GET /oauth/authorize`: checks the request, then shows the consent form
 * to a signed-in dashboard user, or asks them to sign in first. Every error
 * is shown here, never sent back to the client: anyone can register a
 * client with any redirect URI, so redirecting before a person has seen
 * the consent page would make this an open redirector (RFC 9700 §4.11.2).
 *
 * @param {ConsentDeps} deps - The module context and the store
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply
 * @returns {Promise<FastifyReply>} The sent reply
 */
export const showConsent = async ({ ctx, store }, request, reply) => {
  const query = readParams(authorizeQuery, request.query);

  if (!query) {
    return sendError(
      reply,
      400,
      'This link repeats a parameter or has one too long: start again from the application.'
    );
  }

  const target = await targetOf(store, query);

  if ('error' in target) {
    return sendError(reply, 400, target.error);
  }

  const { client, redirectUri } = target;
  const issuer = await issuerOf(ctx, request);
  const state = query.state ?? null;
  /**
   * Shows why the request cannot be answered, on Vespiary's own page.
   *
   * @param {string} error - The OAuth error code
   * @param {string} description - What went wrong
   * @returns {FastifyReply} The sent reply
   */
  const fail = (error, description) =>
    sendError(
      reply,
      400,
      `${client.name} sent a sign-in request Vespiary cannot answer (${error}: ${description}). Start again from the application.`
    );

  if (query.response_type !== 'code') {
    return fail('unsupported_response_type', 'only the code flow is supported');
  }

  const codeChallenge = query.code_challenge;

  if (!codeChallenge || query.code_challenge_method !== 'S256') {
    return fail('invalid_request', 'PKCE with S256 is required');
  }

  const resource = query.resource ?? resourceOf(issuer);

  if (resource !== resourceOf(issuer)) {
    return fail(
      'invalid_target',
      `this server issues tokens for ${resourceOf(issuer)} only`
    );
  }

  if (request.auth?.via !== 'web' || !request.auth.sessionKey) {
    return signInPage(reply, { client, again: request.url });
  }

  const refused = consentRefusal(request.auth);

  if (refused) {
    return sendError(reply, 403, refused);
  }

  return askConsent({ ctx, store }, request, reply, {
    client,
    redirectUri,
    state,
    codeChallenge,
    resource,
  });
};

/**
 * Keeps a code for the permissions the person chose, of those they may give, and
 * audits the approval.
 *
 * @param {ConsentDeps} deps - The module context and the store
 * @param {{ auth: Auth, client: OAuthClient, pending: PendingRequest,
 * form: Record<string,unknown> }} answer - Who approved, for which client and
 * request, and the boxes they ticked
 * @returns {Promise<string>} The code
 */
const grantCode = async ({ ctx, store }, { auth, client, pending, form }) => {
  // Only an outstanding form from an older node can grant a role.
  const current = offeredTo(auth);
  const permissions = pending.offered?.filter(
    action => form[`allow_${action}`] === 'on' && current.includes(action)
  );
  const role =
    !permissions && auth.role === 'admin'
      ? (OAUTH_ROLES.find(item => item === form.role) ?? 'observer')
      : 'observer';
  const code = randomToken(32);
  const now = ctx.clock.now();

  await store.putCode(code, {
    clientId: client.id,
    role,
    permissions,
    resource: pending.resource,
    approvedBy: auth.actor,
    approvedById: auth.personId ?? null,
    redirectUri: pending.redirectUri,
    codeChallenge: pending.codeChallenge,
    createdAt: now,
    expiresAt: now + CODE_TTL_MS,
  });
  await ctx.services.audit.record({
    actor: auth.actor,
    actorPersonId: auth.personId,
    via: 'web',
    action: 'oauth.authorize',
    target: client.id,
    data: { client: client.name, role, permissions },
  });

  return code;
};

/**
 * The dashboard session a consent answer is made in: the form carries the
 * key of the page whose session cookie it came with, or the request's header
 * does.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {FastifyRequest} request - The request
 * @param {string | undefined} field - The form's key
 * @returns {Auth | null} The session, or null
 */
const dashboardAuth = (ctx, request, field) => {
  const { auth } = request;

  if (auth?.via !== 'web') {
    return null;
  }

  const { webSessions } = ctx.services;
  const sessionId = sessionIdOf(request) ?? '';

  const key = field ?? request.headers[PAGE_KEY_HEADER];

  return matchesKey(key, webSessions.browserKeys(sessionId).key) ? auth : null;
};

/**
 * `POST /oauth/authorize`: the consent form's answer. Only the dashboard
 * session that saw the page may answer it, once; the global same-origin
 * check has already refused a form sent from another site.
 *
 * @param {ConsentDeps} deps - The module context and the store
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply
 * @returns {Promise<FastifyReply>} The sent reply
 */
export const answerConsent = async ({ ctx, store }, request, reply) => {
  const form = readParams(consentForm, request.body);

  if (!form) {
    return sendError(reply, 400, EXPIRED);
  }

  const auth = dashboardAuth(ctx, request, form.page_key);

  if (!auth) {
    return sendError(reply, 401, SIGN_IN_AGAIN);
  }

  const refused = consentRefusal(auth);

  if (refused) {
    return sendError(reply, 403, refused);
  }

  if (form.decision === 'approve' && !isConfirmed(auth, ctx.clock.now())) {
    // The request is not used up, so its page can be answered again.
    return confirmPage(reply, {
      auth,
      name: 'an application',
      next: 'Go back to the page before this one and approve again.',
    });
  }

  const pending = await store.takeRequest(form.request ?? '');
  const client = await store.getClient(pending?.clientId ?? '');

  if (!pending || !client || pending.sessionKey !== auth.sessionKey) {
    return sendError(reply, 400, EXPIRED);
  }

  const issuer = await issuerOf(ctx, request);
  const answer = { state: pending.state, iss: issuer };

  if (form.decision !== 'approve') {
    await ctx.services.audit.record({
      actor: auth.actor,
      actorPersonId: auth.personId,
      via: 'web',
      action: 'oauth.deny',
      target: client.id,
      data: { client: client.name },
    });

    return redirectBack(reply, pending.redirectUri, {
      ...answer,
      error: 'access_denied',
    });
  }

  if (legacyLimited(pending, auth)) {
    return sendError(reply, 403, EXPIRED);
  }
  const code = await grantCode({ ctx, store }, { auth, client, pending, form });

  return redirectBack(reply, pending.redirectUri, { ...answer, code });
};
