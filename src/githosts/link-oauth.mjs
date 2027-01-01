/**
 * Signing in at a Gitea host to prove which account is one's own. Gitea has no
 * sign-in with a code, so the browser goes there and comes back, through an
 * OAuth app that is for this alone: Gitea keeps one grant per person and app and
 * refuses another scope, so the app of Vespiary's own account cannot serve both.
 * Only who it is gets asked, and the token is dropped.
 */

import { hash } from 'node:crypto';

import { invalid, notFound } from '#core/errors.mjs';
import { randomToken } from '#core/ids.mjs';
import { LINK_SIGN_IN_TIMEOUT_MS } from '#git/constants.mjs';
import { whoami } from '#git/hosts.mjs';
import { hostRequest } from '#git/http.mjs';
import { saveLink } from '#git/link-save.mjs';

import { targetOf } from './adapters.mjs';
import { ensureScopedOAuth } from './browser-oauth.mjs';

/** @import { DeviceOwner } from '#git/device.mjs' */
/** @import { GitRouteContext } from '#git/routes.mjs' */

/** @typedef {{ clientId: string, baseUrl: string, server: string }} OAuthApp - With the API address that says who signed in */
/** @typedef {DeviceOwner & { personId: string }} LinkOwner */
/** @typedef {{ owner: LinkOwner, app: OAuthApp, verifier: string, redirectUri: string, deadline: number }} Pending */

/** @type {WeakMap<GitRouteContext['services'], Map<string, Pending>>} */
const pendingLinks = new WeakMap();
/**
 * @param {GitRouteContext} ctx - Services and clock
 * @returns {Map<string, Pending>} The sign-ins that still wait, by state
 */
const pendingFor = ({ services, clock }) => {
  const active = pendingLinks.get(services) ?? new Map();
  pendingLinks.set(services, active);
  const now = clock.now();

  for (const [state, flow] of active) {
    if (flow.deadline <= now) {
      active.delete(state);
    }
  }

  return active;
};

/**
 * Starts a sign-in at a Gitea host. A person has one at a time.
 *
 * @param {GitRouteContext} ctx - Services, host and clock
 * @param {OAuthApp} app - The app to sign in through
 * @param {LinkOwner} owner - The person, and the session only they have
 * @returns {Promise<{ url: string }>} Where to sign in
 */
export const startLinkOAuth = async (ctx, app, owner) => {
  const instance = await ctx.services.settings.get('instance');
  const publicUrl = instance.publicUrl;

  if (!publicUrl?.startsWith('https://')) {
    throw invalid(
      'An owner has to set the HTTPS public URL of this instance first'
    );
  }

  const target = {
    kind: /** @type {const} */ ('gitea'),
    baseUrl: app.baseUrl,
  };
  await ensureScopedOAuth(ctx.host, target);
  const baseUrl = targetOf(target).baseUrl;
  const redirectUri = `${publicUrl.replace(/\/+$/, '')}/integrations/git`;
  const verifier = randomToken(32);
  const state = `vgs_${randomToken(32)}`;
  const flows = pendingFor(ctx);

  for (const [key, flow] of flows) {
    if (flow.owner.personId === owner.personId) {
      flows.delete(key);
    }
  }

  flows.set(state, {
    owner,
    app: { ...app, baseUrl },
    verifier,
    redirectUri,
    deadline: ctx.clock.now() + LINK_SIGN_IN_TIMEOUT_MS,
  });
  const params = new URLSearchParams({
    client_id: app.clientId,
    response_type: 'code',
    redirect_uri: redirectUri,
    scope: 'read:user',
    state,
    code_challenge_method: 'S256',
    code_challenge: hash('sha256', verifier, 'base64url'),
  });

  return { url: `${baseUrl}/login/oauth/authorize?${params}` };
};

/**
 * Asks the host who came back, and links that account.
 *
 * @param {GitRouteContext} ctx - Services, host and clock
 * @param {{ code: string, state: string }} answer - What the host sent back
 * @param {string} key - The session asking, which has to be the one that began
 * @returns {Promise<string>} The link's id
 */
export const finishLinkOAuth = async (ctx, { code, state }, key) => {
  const flows = pendingFor(ctx);
  const flow = flows.get(state);

  if (!flow || flow.owner.key !== key) {
    throw notFound('This sign-in has expired or belongs to another session');
  }

  flows.delete(state);
  const { app, verifier, redirectUri, owner } = flow;
  const { baseUrl, host } = targetOf({
    kind: 'gitea',
    baseUrl: app.baseUrl,
  });
  const response = await hostRequest(
    ctx.host.fetch,
    `${baseUrl}/login/oauth/access_token`,
    {
      method: 'POST',
      form: {
        code,
        grant_type: 'authorization_code',
        client_id: app.clientId,
        redirect_uri: redirectUri,
        code_verifier: verifier,
      },
    }
  );
  const token = response.body?.access_token;

  if (response.status !== 200 || typeof token !== 'string' || !token) {
    throw invalid(`${host} did not complete the sign-in`);
  }

  const user = await whoami(
    ctx.host,
    /** @type {any} */ ({
      host,
      hostType: 'gitea',
      apiUrl: app.server,
      method: 'oauth',
    }),
    token
  );

  return saveLink(ctx.services, owner, {
    host,
    hostType: 'gitea',
    server: app.server,
    user,
  });
};
