import { hash } from 'node:crypto';

import { z } from 'zod';

import { invalid, notFound } from '#core/errors.mjs';
import { randomToken } from '#core/ids.mjs';
import { hostRequest } from '#git/http.mjs';
import { recordTerms } from '#integrations/terms.mjs';

import { targetOf } from './adapters.mjs';
import { selection, unionSelection } from './catalogue.mjs';
import {
  baseUrl as baseUrlSchema,
  inspectConnection,
  plan,
  validateReplacement,
} from './connection.mjs';
import { discover } from './inspection.mjs';

/** @import { GitRouteContext } from '#git/routes.mjs' */
/** @import { GitAccountRecord } from '#git/types.d.ts' */
/** @import { z as Z } from 'zod' */

export const browserStart = z.strictObject({
  baseUrl: baseUrlSchema,
  selection,
  label: z.string().trim().min(1).max(64),
  clientId: z.string().trim().min(1).max(200),
  accountId: z.string().min(1).max(100).optional(),
  isDefault: z.boolean().default(false),
});

export const browserFinish = z.strictObject({
  code: z.string().min(1).max(2048),
  state: z.string().regex(/^vg[wc]_[a-zA-Z0-9_-]{43}$/),
});

/**
 * @typedef {{
 * owner:string, verifier:string, deadline:number, redirectUri:string,
 * input:Z.output<typeof browserStart>, account?:GitAccountRecord,
 * receipt:Parameters<typeof recordTerms>[1]
 * }} Pending
 */

/** @type {WeakMap<GitRouteContext['services'],Map<string,Pending>>} */
const pendingFlows = new WeakMap();
const duration = 10 * 60 * 1000;

/**
 * Bound pending authorizations to the lifetime of the daemon and prune them.
 * @param {GitRouteContext} ctx - Services and clock
 * @returns {Map<string,Pending>} Active flows
 */
const pendingFor = ({ services, clock }) => {
  const active = pendingFlows.get(services) ?? new Map();
  pendingFlows.set(services, active);
  const now = clock.now();
  for (const [key, flow] of active) {
    if (flow.deadline <= now) {
      active.delete(key);
    }
  }
  return active;
};

/**
 * Resolve the installation and keep an edit on the same connection.
 * @param {GitRouteContext} ctx - Services and host
 * @param {Z.output<typeof browserStart>} input - Sign-in request
 * @returns {Promise<GitAccountRecord|undefined>} Connection being replaced
 */
const browserAccount = async ({ services }, input) => {
  if (!input.accountId) {
    return undefined;
  }
  const account = await services.git.getAccount(input.accountId, {
    idOnly: true,
  });
  if (
    account.connection?.auth !== 'oauth' ||
    account.connection.baseUrl !== input.baseUrl ||
    account.label !== input.label
  ) {
    throw invalid(
      'Re-authorization must use the existing Gitea account and host'
    );
  }
  return account;
};

/**
 * Older Gitea OAuth apps can silently ignore granular scopes.
 * @param {GitRouteContext['host']} host - Guarded host transport
 * @param {import('./types.d.ts').HostTarget} target - Installation
 */
const ensureScopedOAuth = async (host, target) => {
  const report = await discover(host.fetch, target);
  if (!report.reachable || !report.auth.includes('oauth')) {
    throw invalid(
      'Scoped OAuth requires Gitea 1.23 or later. This installation can use a personal access token.'
    );
  }
};

/**
 * Start a browser authorization using a public Gitea OAuth app with PKCE.
 * @param {GitRouteContext} ctx - Services and host
 * @param {Z.output<typeof browserStart>} input - Sign-in request
 * @param {{key:string,web:boolean,receipt:Pending['receipt']}} owner - Authenticated administrator
 * @returns {Promise<{url:string}>} Authorization link
 */
export const startBrowserOAuth = async (ctx, input, owner) => {
  const { publicUrl } = await ctx.services.settings.get('instance');
  if (!publicUrl || !publicUrl.startsWith('https://')) {
    throw invalid(
      'Set the HTTPS instance public URL before connecting an OAuth app'
    );
  }
  const target = {
    kind: /** @type {const} */ ('gitea'),
    baseUrl: input.baseUrl,
  };
  await ensureScopedOAuth(ctx.host, target);
  const { baseUrl } = targetOf(target);
  const account = await browserAccount(ctx, { ...input, baseUrl });
  const previous = account?.connection;
  const selected = previous
    ? unionSelection(
        unionSelection(previous.selection, previous.needs),
        input.selection
      )
    : input.selection;
  const proposed = plan(target, 'oauth', selected);
  if (!proposed.scope) {
    throw invalid('Select at least one scoped Gitea permission');
  }
  const flows = pendingFor(ctx);
  if (flows.size >= 32) {
    throw invalid('Too many git host authorizations are pending');
  }
  const redirectUri = `${publicUrl.replace(/\/+$/, '')}/integrations/git`;
  const verifier = randomToken(32);
  const state = (owner.web ? 'vgw_' : 'vgc_') + randomToken(32);
  flows.set(state, {
    owner: owner.key,
    receipt: owner.receipt,
    verifier,
    redirectUri,
    account,
    deadline: ctx.clock.now() + duration,
    input: { ...input, baseUrl, selection: selected },
  });
  const params = new URLSearchParams({
    client_id: input.clientId,
    response_type: 'code',
    redirect_uri: redirectUri,
    scope: proposed.scope,
    state,
    code_challenge_method: 'S256',
    code_challenge: hash('sha256', verifier, 'base64url'),
  });
  return { url: `${baseUrl}/login/oauth/authorize?${params}` };
};

/**
 * Exchange a one-use code and verify the resulting credential.
 * @param {GitRouteContext} ctx - Services and host
 * @param {Pending} flow - Authenticated pending grant
 * @param {string} code - Provider code
 * @returns {Promise<GitAccountRecord>} Updated connection
 */
const exchange = async (
  ctx,
  { input, account, verifier, redirectUri },
  code
) => {
  const target = {
    kind: /** @type {const} */ ('gitea'),
    baseUrl: input.baseUrl,
  };
  const { baseUrl } = targetOf(target);
  const response = await hostRequest(
    ctx.host.fetch,
    `${baseUrl}/login/oauth/access_token`,
    {
      method: 'POST',
      form: {
        code,
        grant_type: 'authorization_code',
        client_id: input.clientId,
        redirect_uri: redirectUri,
        code_verifier: verifier,
      },
    }
  );
  const token = response.body?.access_token;
  if (response.status !== 200 || typeof token !== 'string' || !token) {
    throw invalid('Gitea could not complete OAuth authorization');
  }
  const expiry = Number(response.body.expires_in) * 1000;
  const state = await inspectConnection(ctx, target, {
    auth: 'oauth',
    selected: input.selection,
    token,
    expiresAt:
      Number.isFinite(expiry) && expiry > 0 ? ctx.clock.now() + expiry : null,
  });
  validateReplacement(state, account?.connection?.inspection);
  return persistBrowserCredential(
    ctx,
    { input, account, target },
    { state, token, refreshToken: response.body.refresh_token }
  );
};

/**
 * Save the inspected credential only for the sign-in that owns it.
 * @param {GitRouteContext} ctx - Services
 * @param {{input:Pending['input'],account?:GitAccountRecord,target:import('./types.d.ts').HostTarget}} flow - Sign-in inputs
 * @param {{state:import('./types.d.ts').Connection,token:string,refreshToken?:string}} verified - Candidate credential
 * @returns {Promise<GitAccountRecord>} Updated account
 */
const persistBrowserCredential = (
  ctx,
  { input, account, target },
  { state, token, refreshToken }
) => {
  const { host, apiUrl } = targetOf(target);
  const credential = {
    secret: JSON.stringify({
      accessToken: token,
      refreshToken: refreshToken ?? null,
      clientSecret: null,
    }),
    expiresAt: state.inspection.expiresAt,
    clientId: input.clientId,
  };
  if (account) {
    return ctx.services.git.updateAccount(account.id, credential, {
      state,
      revision: account.connectionRevision ?? 0,
    });
  }
  return ctx.services.git.createAccount(
    {
      ...credential,
      label: input.label,
      host,
      apiUrl,
      hostType: 'gitea',
      method: 'oauth',
      isDefault: input.isDefault,
    },
    state
  );
};

/**
 * Complete authorization for the same administrator and browser session.
 * @param {GitRouteContext} ctx - Services and host
 * @param {Z.output<typeof browserFinish>} answer - Provider callback values
 * @param {{key:string,actor:string}} owner - Authenticated administrator
 * @returns {Promise<GitAccountRecord>} Signed-in account
 */
export const finishBrowserOAuth = async (ctx, answer, owner) => {
  const flows = pendingFor(ctx);
  const flow = flows.get(answer.state);
  if (!flow || flow.owner !== owner.key) {
    throw notFound(
      'Git authorization has expired or belongs to another session'
    );
  }
  flows.delete(answer.state);
  const account = await exchange(ctx, flow, answer.code);
  await recordTerms(ctx.services, flow.receipt, account.id);
  await ctx.services.audit.record({
    actor: owner.actor,
    via: 'git-oauth',
    action: flow.account ? 'git.account.permissions' : 'git.account.signin',
    target: account.id,
    data: { host: account.host, capabilities: flow.input.selection },
  });
  return account;
};
