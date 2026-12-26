import { isConfirmed } from '#access/sensitive.mjs';
import { randomToken } from '#core/ids.mjs';

import { isProjectLimited } from '../scope/visibility.mjs';
import {
  CODE_TTL_MS,
  DEFAULT_OAUTH_ROLE,
  LOOPBACK_HOSTS,
  OAUTH_ROLES,
  REQUEST_TTL_MS,
} from './constants.mjs';
import { authorizeQuery, consentForm, readParams } from './forms.mjs';
import { escapeHtml, sendError, sendPage } from './page.mjs';
import { issuerOf, resourceOf } from './site.mjs';

/** @import { FastifyReply, FastifyRequest } from 'fastify' */
/** @import { Auth } from '#api/types.d.ts' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { AuthorizeQuery } from './forms.mjs' */
/** @import { OAuthStore } from './store.mjs' */
/** @import { OAuthClient, OAuthRole, PendingRequest } from './types.d.ts' */

/** @typedef {{ ctx: ModuleContext, store: OAuthStore }} ConsentDeps */

/** What the person is told when a consent answer finds no request. */
const EXPIRED =
  'This page expired or was answered already: start again from the application.';

/**
 * What a person limited to some projects is told: an MCP client reads every
 * project, so they may not connect one.
 */
const LIMITED =
  'Your permissions limit you to some projects, and an MCP client reads all of them: ask an owner to connect it.';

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

  return isProjectLimited(auth) ? LIMITED : null;
};

/** What each role may do, as the consent page says it. */
const ROLE_TEXT = {
  observer:
    'Observer: read the status, queue, jobs, requests, approvals, nodes and usage.',
  operator:
    'Operator: also steer the queue, answer requests, drain nodes and stop runners, each ' +
    'destructive step confirmed. Never approves anything. No settings, accounts or secrets.',
  admin:
    "Admin: everything an operator does, and start runners, turn a node's capabilities on and read the audit " +
    'log. Approving still stays with you, outside the client.',
};

/**
 * The role the page offers first: `observer` when the scope asks for it and
 * not for `operator`, else `operator`. Never `admin`, whatever the client
 * asks: a client registers anonymously under any name it likes, so only the
 * person picks admin. Other scope values (`openid`, `offline_access`) are
 * ignored.
 *
 * @param {string | undefined} scope - The space-separated scope
 * @returns {OAuthRole} The role the page offers first
 */
const requestedRole = scope => {
  const asked = new Set((scope ?? '').split(/\s+/));

  return asked.has('observer') && !asked.has('operator')
    ? 'observer'
    : DEFAULT_OAUTH_ROLE;
};

/**
 * The roles a dashboard session may give a client: any for an admin (an
 * owner's passkey), only `observer` for anyone else, who reads on the
 * dashboard too. A client's role does not follow its person's permissions:
 * MCP's `operator` reaches more than any of them gives, and a person limited
 * to some projects is refused before this (`LIMITED`).
 *
 * @param {Auth} auth - The signed-in person
 * @returns {readonly OAuthRole[]} The roles the page offers
 */
const grantableRoles = auth =>
  auth.role === 'admin' ? OAUTH_ROLES : ['observer'];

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
 * @param {{ name: string, next: string, link?: string }} page - What asks for
 * access, the step after the passkey, and the page that continues, if any
 * @returns {FastifyReply} The sent reply
 */
const confirmPage = (reply, { name, next, link }) =>
  sendPage(reply, {
    status: 200,
    title: 'Confirm with your passkey',
    body: `<p>To connect <strong>${escapeHtml(name)}</strong>, use your passkey first. You used it more than ten minutes ago.</p>
<ol>
  <li><a href="/#/confirm" target="_blank" rel="noopener">Open the dashboard</a> and confirm there.</li>
  <li>${escapeHtml(next)}</li>
</ol>${link ? `\n<p><a class="button primary" href="${escapeHtml(link)}">Continue</a></p>` : ''}`,
  });

/**
 * The consent form: who asks, where the answer goes, and which role to give.
 *
 * @param {FastifyReply} reply - The reply
 * @param
 * {{ client: OAuthClient, id: string, pending: PendingRequest, grantable: readonly OAuthRole[] }}
 * page - The client, the request id, the request and the roles offered
 * @returns {FastifyReply} The sent reply
 */
const consentPage = (reply, { client, id, pending, grantable }) => {
  const target = URL.parse(pending.redirectUri);
  const destination = target?.host || target?.protocol || pending.redirectUri;
  const roles = grantable
    .map(
      role => `<label><input type="radio" name="role" value="${role}"${role === pending.role ? ' checked' : ''} />
    ${escapeHtml(ROLE_TEXT[role])}</label>`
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
  <fieldset>
    <legend>What it may do</legend>
    ${roles}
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
 * @param {Pick<PendingRequest, 'redirectUri' | 'state' | 'codeChallenge' | 'resource'> & { client: OAuthClient, scope: string | undefined }} asked
 * - What the client asked for
 * @returns {Promise<FastifyReply>} The sent reply
 */
const askConsent = async (
  { ctx, store },
  request,
  reply,
  { client, scope, ...asked }
) => {
  const auth = /** @type {Auth & { sessionKey: string }} */ (request.auth);

  if (!isConfirmed(auth, ctx.clock.now())) {
    return confirmPage(reply, {
      name: client.name,
      next: 'Come back to this page and press Continue.',
      link: request.url,
    });
  }

  const id = randomToken(18);
  const grantable = grantableRoles(auth);
  const role = requestedRole(scope);
  /** @type {PendingRequest} */
  const pending = {
    ...asked,
    clientId: client.id,
    role: grantable.includes(role) ? role : 'observer',
    sessionKey: auth.sessionKey,
    expiresAt: ctx.clock.now() + REQUEST_TTL_MS,
  };

  await store.putRequest(id, pending);

  return consentPage(reply, { client, id, pending, grantable });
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
    scope: query.scope,
  });
};

/**
 * Keeps a code for the role the person chose, of those they may give, and
 * audits the approval.
 *
 * @param {ConsentDeps} deps - The module context and the store
 * @param {{ auth: Auth, client: OAuthClient, pending: PendingRequest,
 * chosen: string | undefined }} answer - Who approved, for which client and
 * request, and the role they picked
 * @returns {Promise<string>} The code
 */
const grantCode = async ({ ctx, store }, { auth, client, pending, chosen }) => {
  const grantable = grantableRoles(auth);
  const role =
    grantable.find(item => item === chosen) ??
    (grantable.includes(pending.role) ? pending.role : 'observer');
  const code = randomToken(32);
  const now = ctx.clock.now();

  await store.putCode(code, {
    clientId: client.id,
    role,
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
    data: { client: client.name, role },
  });

  return code;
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
  const { auth } = request;

  if (auth?.via !== 'web') {
    return sendError(
      reply,
      401,
      'Sign in to the dashboard, then start again from the application.'
    );
  }

  if (!form) {
    return sendError(reply, 400, EXPIRED);
  }

  const refused = consentRefusal(auth);

  if (refused) {
    return sendError(reply, 403, refused);
  }

  if (form.decision === 'approve' && !isConfirmed(auth, ctx.clock.now())) {
    // The request is not used up, so its page can be answered again.
    return confirmPage(reply, {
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

  const code = await grantCode(
    { ctx, store },
    { auth, client, pending, chosen: form.role }
  );

  return redirectBack(reply, pending.redirectUri, { ...answer, code });
};
