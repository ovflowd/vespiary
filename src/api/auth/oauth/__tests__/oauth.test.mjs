import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { after, before, describe, it } from 'node:test';

import { UnauthorizedError } from '@modelcontextprotocol/sdk/client/auth.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

import { testSession, webHeaders } from '#api/auth/__tests__/session-case.mjs';
import { SESSION_COOKIE_INSECURE } from '#api/constants.mjs';
import { MINUTE_MS } from '#core/constants.mjs';
import { createMcpModule } from '#mcp/index.mjs';
import { openStore } from '#store/index.mjs';
import { startTestDaemon } from '#test/daemon.mjs';
import { call, connect, ok } from '#test/mcp-client.mjs';
import { createProject } from '#test/services.mjs';
import { ageSessions } from '#test/sessions.mjs';

import { OAUTH_SWEEP_MS } from '../constants.mjs';
import { refreshGrant } from '../grants.mjs';
import { createOAuthStore } from '../store.mjs';

/** @import { OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js' */
/** @import { OAuthTestConsent } from './types.d.ts' */
/** @import { TestDaemon } from '#test/types.d.ts' */

const REDIRECT = 'http://127.0.0.1:9/callback';

/**
 * A PKCE verifier and its S256 challenge.
 *
 * @returns {{ verifier: string, challenge: string }} The pair
 */
const pkce = () => {
  const verifier = randomBytes(32).toString('base64url');

  return {
    verifier,
    challenge: createHash('sha256').update(verifier).digest('base64url'),
  };
};

/**
 * A form body.
 *
 * @param {Record<string, string>} fields - The fields
 * @returns {{ headers: Record<string, string>, body: string }} The request
 * parts
 */
const form = fields => ({
  headers: { 'content-type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams(fields).toString(),
});

/**
 * The `Origin` a browser sends with a page's form POST, by the page's
 * referrer policy (Fetch, "append a request `Origin` header"): `null` under
 * `no-referrer`, under `same-origin` when the form posts to another origin,
 * and under the strict policies from https to http. The page's meta tag wins
 * over its header, as in a browser.
 *
 * @param {Response} page - The page with the form
 * @param {string} html - Its HTML
 * @param {string} action - Where the form posts
 * @returns {string} The Origin header
 */
const browserOrigin = (page, html, action) => {
  const policy =
    /<meta name="referrer" content="([^"]+)"/.exec(html)?.[1] ??
    page.headers.get('referrer-policy')?.split(',').at(-1)?.trim() ??
    'strict-origin-when-cross-origin';
  const from = new URL(page.url);
  const to = new URL(action, page.url);
  const downgrade = from.protocol === 'https:' && to.protocol !== 'https:';
  const strict = [
    'no-referrer-when-downgrade',
    'strict-origin',
    'strict-origin-when-cross-origin',
  ];

  if (
    policy === 'no-referrer' ||
    (policy === 'same-origin' && from.origin !== to.origin) ||
    (strict.includes(policy) && downgrade)
  ) {
    return 'null';
  }

  return from.origin;
};

/**
 * An OAuth client provider of the MCP SDK that remembers everything, as a
 * desktop client would on disk.
 *
 * @returns {OAuthClientProvider & { authUrl: URL | null }} The provider
 */
const memoryProvider = () => {
  /** @type {any} */
  const state = { authUrl: null };

  return {
    get authUrl() {
      return state.authUrl;
    },
    get redirectUrl() {
      return REDIRECT;
    },
    get clientMetadata() {
      return {
        client_name: 'SDK Client',
        redirect_uris: [REDIRECT],
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
      };
    },
    clientInformation: () => state.info,
    saveClientInformation: info => {
      state.info = info;
    },
    tokens: () => state.tokens,
    saveTokens: tokens => {
      state.tokens = tokens;
    },
    redirectToAuthorization: url => {
      state.authUrl = url;
    },
    saveCodeVerifier: verifier => {
      state.verifier = verifier;
    },
    codeVerifier: () => state.verifier,
  };
};

/**
 * Retrieve the request identifier the server put in the consent form.
 * @param {string} html - Rendered consent page
 * @returns {string | undefined} The server's request identifier
 */
const consentId = html => /name="request" value="([^"]+)"/.exec(html)?.[1];

/**
 * @param {string} value - A code or token
 * @returns {string} What it is stored under
 */
const sha256 = value => createHash('sha256').update(value).digest('hex');

/**
 * @param {string} html - A consent page
 * @returns {Record<string, string>} What a browser sends of what it had ticked
 */
const ticked = html =>
  Object.fromEntries(
    [...html.matchAll(/name="(allow_[a-z:-]+)" checked/g)].map(match => [
      match[1],
      'on',
    ])
  );

describe('OAuth for /mcp', () => {
  /** @type {TestDaemon} */
  let d;
  /** @type {string} */
  let cookie;
  /** @type {string} */
  let otherCookie;

  /**
   * @param {string} value - A session's `name=id` cookie
   * @returns {Record<string, string>} What its dashboard page sends
   */
  const signedIn = value => webHeaders(d.services, value.split('=')[1] ?? '');

  /**
   * @param {string} value - A session's `name=id` cookie
   * @returns {string} The key the consent page's script fills in
   */
  const pageKey = value => signedIn(value)['x-vespiary-key'] ?? '';

  /**
   * Submit consent with the session and origin that a browser would supply.
   * @param {Response} page - The response that rendered the form
   * @param {string} html - Rendered consent page
   * @param {string} id - Server-issued request identifier
   * @param {OAuthTestConsent} answer - Session, decision, and role overrides
   * @returns {Promise<Response>} Unfollowed consent response
   */
  const answerConsent = async (page, html, id, answer) => {
    // Exercise compatibility with a form served by a node before the upgrade.
    if (answer.legacy) {
      const store = createOAuthStore(d.daemon.ctx);
      const pending = await store.takeRequest(id);
      assert.ok(pending);
      delete pending.offered;
      delete pending.boxes;
      await store.putRequest(id, pending);
    }
    const action = '/oauth/authorize';

    return d.httpFetch(action, {
      method: 'POST',
      redirect: 'manual',
      ...form({
        request: id,
        decision: answer.decision ?? 'approve',
        role: answer.role ?? 'operator',
        page_key: pageKey(answer.as ?? cookie),
        ...ticked(html),
        ...answer.fields,
      }),
      headers: {
        ...form({}).headers,
        cookie: answer.as ?? cookie,
        origin: browserOrigin(page, html, action),
      },
    });
  };

  /**
   * Answers the consent page as a signed-in person: loads it, then posts
   * the decision with the Origin a browser would send from that page.
   *
   * @param {string | URL} url - The authorization URL
   * @param {OAuthTestConsent} [answer]
   * - The decision, the role and the session cookie that posts it
   * @returns {Promise<URL>} Where the browser is sent back to
   */
  const consent = async (url, answer = {}) => {
    const page = await fetch(url, { headers: { cookie } });
    const html = await page.text();
    const id = consentId(html);
    assert.ok(id, html);
    const action = /<form method="post" action="([^"]+)"/.exec(html)?.[1];
    assert.equal(action, '/oauth/authorize');
    const answered = await answerConsent(page, html, id, answer);
    const detail = await answered.text();
    assert.equal(answered.status, 302, detail);

    return new URL(answered.headers.get('location') ?? '');
  };

  /**
   * Registers a public client.
   *
   * @param {Record<string, unknown>} [metadata] - Extra metadata
   * @returns {Promise<any>} The registration
   */
  const register = async (metadata = {}) => {
    const response = await d.httpFetch('/oauth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Test Client',
        redirect_uris: [REDIRECT],
        token_endpoint_auth_method: 'none',
        ...metadata,
      }),
    });

    const body = await response.json();

    return { status: response.status, body };
  };

  /**
   * The authorization URL for a client.
   *
   * @param {string} clientId - The client
   * @param {Record<string, string>} [params] - More or other parameters
   * @returns {string} The URL
   */
  const authorizeUrl = (clientId, params = {}) =>
    `${d.url}/oauth/authorize?${new URLSearchParams({
      response_type: 'code',
      client_id: clientId,
      redirect_uri: REDIRECT,
      code_challenge: 'x'.repeat(43),
      code_challenge_method: 'S256',
      state: 'st',
      ...params,
    })}`;

  /**
   * Posts to the token endpoint.
   *
   * @param {Record<string, string>} fields - The form
   * @param {Record<string, string>} [headers] - More headers
   * @returns {Promise<{ status: number, body: any, headers: Headers }>} The
   * answer
   */
  const token = async (fields, headers = {}) => {
    const response = await d.httpFetch('/oauth/token', {
      method: 'POST',
      ...form(fields),
      headers: { ...form({}).headers, ...headers },
    });

    const body = await response.json();

    return { status: response.status, body, headers: response.headers };
  };

  /**
   * Posts one JSON-RPC message to /mcp, in a session when given its id.
   *
   * @param {string} bearer - The access token
   * @param {Record<string, unknown>} message - The message
   * @param {string} [session] - The session id
   * @returns {Promise<{ status: number, session: string | null, text: string }>}
   * The status, the session id the server gave and the body
   */
  const rpc = async (bearer, message, session) => {
    const response = await d.httpFetch('/mcp', {
      method: 'POST',
      token: bearer,
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': '2025-11-25',
        ...(session ? { 'mcp-session-id': session } : {}),
      },
      body: JSON.stringify({ jsonrpc: '2.0', ...message }),
    });
    const text = await response.text();

    return {
      status: response.status,
      session: response.headers.get('mcp-session-id'),
      text,
    };
  };

  /**
   * Opens a session as a client that can confirm (elicitation).
   *
   * @param {string} bearer - The access token
   * @returns {Promise<string>} The session id
   */
  const openSession = async bearer => {
    const opened = await rpc(bearer, {
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-11-25',
        capabilities: { elicitation: { form: {} } },
        clientInfo: { name: 'Desk', version: '1' },
      },
    });
    assert.equal(opened.status, 200, opened.text);
    assert.ok(opened.session, 'a client that can confirm gets a session');
    const ready = await rpc(
      bearer,
      { method: 'notifications/initialized' },
      opened.session
    );
    assert.equal(ready.status, 202, ready.text);

    return opened.session;
  };

  /**
   * Adds a public client straight to the store: registering over HTTP is
   * rate limited to 10 a minute per address, which the earlier tests use up.
   *
   * @param {string} [name] - Its name
   * @param {string[]} [redirectUris] - Where it may be sent back
   * @returns {Promise<string>} Its id
   */
  const addClient = async (name = 'Test Client', redirectUris = [REDIRECT]) => {
    const id = `oc_${randomBytes(8).toString('hex')}`;
    await createOAuthStore(d.daemon.ctx).saveClient({
      id,
      name,
      redirectUris,
      authMethod: 'none',
      secretHash: null,
      createdAt: Date.now(),
      lastUsedAt: null,
    });

    return id;
  };

  /**
   * Adds a public client, or takes one, and signs it in with a role.
   *
   * @param {{ clientId?: string, name?: string, role?: string }} [options]
   * - The client, or the name to register one under, and the role to grant
   * @returns {Promise<{ clientId: string, code: string, verifier: string,
   * tokens: any }>} The client, the code it redeemed and its tokens
   */
  const signInClient = async (options = {}) => {
    let clientId = options.clientId;
    if (!clientId) {
      clientId = await addClient(options.name);
    }
    const pair = pkce();
    const back = await consent(
      authorizeUrl(clientId, { code_challenge: pair.challenge }),
      { legacy: true, role: options.role ?? 'operator' }
    );
    const code = back.searchParams.get('code') ?? '';
    const issued = await token({
      grant_type: 'authorization_code',
      code,
      code_verifier: pair.verifier,
      client_id: clientId,
    });
    assert.equal(issued.status, 200, JSON.stringify(issued.body));

    return { clientId, code, verifier: pair.verifier, tokens: issued.body };
  };

  /**
   * Posts a raw form body, which may repeat a parameter.
   *
   * @param {string} path - The endpoint
   * @param {string} body - The body
   * @returns {Promise<Response>} The answer
   */
  const postForm = (path, body) =>
    d.httpFetch(path, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body,
    });

  /**
   * Whether an access token still opens /mcp.
   *
   * @param {string} bearer - The access token
   * @returns {Promise<number>} The status of a tools/list
   */
  const mcpStatus = async bearer => {
    const answer = await rpc(bearer, { id: 1, method: 'tools/list' });

    return answer.status;
  };

  before(async () => {
    d = await startTestDaemon({ modules: [createMcpModule()] });
    const owner = await d.services.people.create({
      name: 'Owner',
      roles: ['owner'],
    });
    await d.services.webSessions.addCredential({
      id: 'cred',
      userLabel: 'laptop',
      personId: owner.id,
      publicKey: new Uint8Array([1]),
    });
    for (const which of ['main', 'other']) {
      const session = await d.services.webSessions.create({
        credentialId: 'cred',
        ttlMs: 3_600_000,
      });
      const value = `${SESSION_COOKIE_INSECURE}=${session.sessionId}`;
      if (which === 'main') {
        cookie = value;
      } else {
        otherCookie = value;
      }
    }
  });

  after(() => d.stop());

  it('points clients from a 401 to the metadata of the resource and the server', async () => {
    const refused = await d.httpFetch('/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(refused.status, 401);
    assert.equal(
      refused.headers.get('www-authenticate'),
      `Bearer realm="vespiary", resource_metadata="${d.url}/.well-known/oauth-protected-resource/mcp"`
    );
    const invalid = await d.httpFetch('/mcp', {
      method: 'POST',
      token: 'vsp_t_0000000000aaaaaaaaaaaa_xxxxxxxxxxxxxxxxxxxxxxxx',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(invalid.status, 401);
    assert.match(
      invalid.headers.get('www-authenticate') ?? '',
      /resource_metadata/
    );

    const resource = await d.httpFetch(
      '/.well-known/oauth-protected-resource/mcp'
    );
    assert.equal(resource.headers.get('access-control-allow-origin'), '*');
    const metadata = await resource.json();
    assert.equal(metadata.resource, `${d.url}/mcp`);
    assert.deepEqual(metadata.authorization_servers, [d.url]);
    assert.deepEqual(metadata.scopes_supported, [
      'observer',
      'operator',
      'admin',
      'ask',
      'request',
      'approve',
      'queue',
      'steer',
      'operate',
      'manage',
      'own',
      'owner',
    ]);

    const server = await d.httpFetch('/.well-known/oauth-authorization-server');
    const document = await server.json();
    assert.equal(document.issuer, d.url);
    assert.equal(document.token_endpoint, `${d.url}/oauth/token`);
    assert.deepEqual(document.code_challenge_methods_supported, ['S256']);

    const preflight = await d.httpFetch('/oauth/token', { method: 'OPTIONS' });
    assert.equal(preflight.status, 204);
  });

  it('signs an MCP SDK client in end to end, with a role the person picks', async () => {
    const provider = memoryProvider();
    const url = new URL(`${d.url}/mcp`);
    const first = new Client({ name: 'sdk', version: '1' });
    await assert.rejects(
      first.connect(
        new StreamableHTTPClientTransport(url, { authProvider: provider })
      ),
      UnauthorizedError
    );
    assert.ok(provider.authUrl, 'the client was sent to the consent page');

    const signedOut = await fetch(provider.authUrl);
    const signIn = await signedOut.text();
    assert.match(signIn, /Connect SDK Client/);
    assert.match(signIn, /Open the dashboard/);

    const back = await consent(provider.authUrl, { role: 'observer' });
    assert.equal(back.origin + back.pathname, REDIRECT);
    assert.equal(back.searchParams.get('iss'), d.url);
    const code = back.searchParams.get('code') ?? '';

    const transport = new StreamableHTTPClientTransport(url, {
      authProvider: provider,
    });
    await transport.finishAuth(code);
    const client = new Client({ name: 'sdk', version: '1' });
    await client.connect(
      new StreamableHTTPClientTransport(url, { authProvider: provider })
    );
    const tools = await client.listTools();
    const names = new Set(tools.tools.map(tool => tool.name));
    assert.ok(names.has('jobs_list'));
    assert.ok(!names.has('queue_cancel'), 'an observer cannot steer');
    await client.close();

    const issued = await provider.tokens();
    const rest = await d.httpFetch('/api/v1/status', {
      token: issued?.access_token,
    });
    assert.equal(rest.status, 401, 'an OAuth token opens /mcp only');
    const why = await rest.text();
    assert.match(why, /works on \/mcp only/);

    const listed = await d.adminFetch('/api/v1/mcp/clients');
    const { clients } = await listed.json();
    const mine = clients.find(
      (/** @type {any} */ item) => item.name === 'SDK Client'
    );
    assert.equal(mine.grants[0].role, 'observer');
    assert.equal(mine.grants[0].approvedBy, 'passkey:laptop');
    const audited = await d.services.audit.list({ action: 'oauth.authorize' });
    assert.equal(audited[0]?.actor, 'passkey:laptop');
  });

  it('redeems a code once, with its verifier, and rotates refresh tokens', async () => {
    const { body: registered } = await register();
    const pair = pkce();
    const back = await consent(
      authorizeUrl(registered.client_id, { code_challenge: pair.challenge }),
      { legacy: true }
    );
    const code = back.searchParams.get('code') ?? '';
    assert.equal(back.searchParams.get('state'), 'st');

    const wrong = await token({
      grant_type: 'authorization_code',
      code,
      code_verifier: 'y'.repeat(43),
      client_id: registered.client_id,
    });
    assert.equal(wrong.body.error, 'invalid_grant');

    const back2 = await consent(
      authorizeUrl(registered.client_id, { code_challenge: pair.challenge }),
      { legacy: true }
    );
    const fields = {
      grant_type: 'authorization_code',
      code: back2.searchParams.get('code') ?? '',
      code_verifier: pair.verifier,
      client_id: registered.client_id,
      redirect_uri: REDIRECT,
    };
    const issued = await token(fields);
    assert.equal(issued.status, 200, JSON.stringify(issued.body));
    assert.equal(issued.body.token_type, 'Bearer');
    assert.equal(issued.body.scope, 'operator');
    assert.equal(issued.body.expires_in, 3600);
    assert.equal(issued.headers.get('cache-control'), 'no-store');

    const tokens = await d.services.tokens.list();
    const access = tokens.find(
      item => item.label === `oauth:Test Client (${registered.client_id})`
    );
    assert.equal(access?.role, 'operator');
    assert.equal(access?.scope, `oauth:${registered.client_id}`);
    const session = await openSession(issued.body.access_token);

    const refreshed = await token({
      grant_type: 'refresh_token',
      refresh_token: issued.body.refresh_token,
      client_id: registered.client_id,
    });
    assert.equal(refreshed.status, 200);
    assert.notEqual(refreshed.body.refresh_token, issued.body.refresh_token);
    const kept = await rpc(
      refreshed.body.access_token,
      { id: 2, method: 'tools/list' },
      session
    );
    assert.equal(kept.status, 200, 'the session outlives the token rotation');
    assert.match(kept.text, /queue_cancel/);
    const stranger = await d.services.tokens.create({
      label: 'stranger',
      role: 'operator',
    });
    const foreign = await rpc(
      stranger.token,
      { id: 3, method: 'tools/list' },
      session
    );
    assert.equal(foreign.status, 404, "another caller's session is not found");
    const old = await d.httpFetch('/mcp', {
      method: 'POST',
      token: issued.body.access_token,
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(old.status, 401, 'the replaced access token is revoked');

    const revoked = await d.httpFetch('/oauth/revoke', {
      method: 'POST',
      ...form({
        token: refreshed.body.refresh_token,
        client_id: registered.client_id,
      }),
    });
    assert.equal(revoked.status, 200);
    const afterRevoke = await token({
      grant_type: 'refresh_token',
      refresh_token: refreshed.body.refresh_token,
      client_id: registered.client_id,
    });
    assert.equal(afterRevoke.body.error, 'invalid_grant');

    const unsupported = await token({
      grant_type: 'password',
      client_id: registered.client_id,
    });
    assert.equal(unsupported.body.error, 'unsupported_grant_type');
  });

  it('gives a confidential client a secret it must present with Basic', async () => {
    const { status, body } = await register({
      token_endpoint_auth_method: undefined,
    });
    assert.equal(status, 201);
    assert.equal(body.token_endpoint_auth_method, 'client_secret_basic');
    assert.ok(body.client_secret);
    const pair = pkce();
    const back = await consent(
      authorizeUrl(body.client_id, { code_challenge: pair.challenge })
    );
    const fields = {
      grant_type: 'authorization_code',
      code: back.searchParams.get('code') ?? '',
      code_verifier: pair.verifier,
    };
    /**
     * Basic credentials.
     *
     * @param {string} secret - The secret to present
     * @returns {Record<string, string>} The header
     */
    const basic = secret => ({
      authorization: `Basic ${Buffer.from(`${body.client_id}:${secret}`).toString('base64')}`,
    });
    const wrong = await token(fields, basic('nope'));
    assert.equal(wrong.status, 401);
    assert.equal(wrong.body.error, 'invalid_client');
    assert.equal(
      wrong.headers.get('www-authenticate'),
      'Basic realm="vespiary"'
    );
    const missing = await token({ ...fields, client_id: body.client_id });
    assert.equal(missing.status, 401);
    const garbled = await token(fields, {
      authorization: `Basic ${Buffer.from('a%zz:b').toString('base64')}`,
    });
    assert.equal(garbled.status, 401, 'malformed encoding is no crash');
    assert.equal(garbled.body.error, 'invalid_client');
    const right = await token(fields, basic(body.client_secret));
    assert.equal(right.status, 200, JSON.stringify(right.body));
  });

  it('refuses bad registrations, bad requests and answers from another site or session', async () => {
    for (const redirect of [
      'javascript:alert(1)',
      'http://evil.example/cb',
      'https://a.example/cb#x',
    ]) {
      const refused = await register({ redirect_uris: [redirect] });
      assert.equal(refused.status, 400, redirect);
      assert.equal(refused.body.error, 'invalid_redirect_uri');
    }
    const native = await register({
      redirect_uris: ['cursor://anysphere/oauth'],
    });
    assert.equal(native.status, 201);
    const grants = await register({ grant_types: ['client_credentials'] });
    assert.equal(grants.body.error, 'invalid_client_metadata');

    const repeated = await fetch(`${authorizeUrl('oc_x')}&state=again`, {
      headers: { cookie },
    });
    assert.equal(repeated.status, 400);
    const repeatedPage = await repeated.text();
    assert.match(repeatedPage, /repeats a parameter/);
    const unknown = await fetch(authorizeUrl('oc_missing'), {
      headers: { cookie },
    });
    assert.equal(unknown.status, 400);
    const unknownPage = await unknown.text();
    assert.match(unknownPage, /does not know/);

    const { body } = await register();
    const elsewhere = await fetch(
      authorizeUrl(body.client_id, {
        redirect_uri: 'http://127.0.0.1:9/other',
      }),
      { headers: { cookie } }
    );
    assert.equal(elsewhere.status, 400);

    for (const [params, error] of /** @type {const} */ ([
      [{ code_challenge_method: 'plain' }, 'invalid_request'],
      [{ code_challenge: '' }, 'invalid_request'],
      [{ response_type: 'token' }, 'unsupported_response_type'],
      [{ resource: 'https://other.example/mcp' }, 'invalid_target'],
    ])) {
      for (const [client, redirect] of [
        [body.client_id, REDIRECT],
        [native.body.client_id, 'cursor://anysphere/oauth'],
      ]) {
        for (const headers of /** @type {Record<string, string>[]} */ ([
          { cookie },
          {},
        ])) {
          const url = authorizeUrl(client ?? '', {
            ...params,
            redirect_uri: redirect ?? '',
          });
          const response = await fetch(url, { headers, redirect: 'manual' });
          assert.equal(response.status, 400, error);
          assert.equal(
            response.headers.get('location'),
            null,
            'never an open redirect before the person approves'
          );
          const shown = await response.text();
          assert.match(shown, new RegExp(`${error}:`));
        }
      }
    }

    const page = await fetch(authorizeUrl(body.client_id), {
      headers: { cookie },
    });
    assert.match(
      page.headers.get('content-security-policy') ?? '',
      /form-action 'self' http:\/\/127\.0\.0\.1:9/
    );
    const html = await page.text();
    assert.equal(page.headers.get('referrer-policy'), 'same-origin');
    assert.match(html, /<meta name="referrer" content="same-origin" \/>/);
    assert.equal(browserOrigin(page, html, '/oauth/authorize'), d.url);
    assert.equal(
      browserOrigin(page, html, REDIRECT),
      'null',
      'the client the answer goes to learns nothing of this page'
    );
    const id = consentId(html) ?? '';
    const hijacked = await d.httpFetch('/oauth/authorize', {
      method: 'POST',
      redirect: 'manual',
      ...form({
        request: id,
        decision: 'approve',
        page_key: pageKey(otherCookie),
      }),
      headers: { ...form({}).headers, cookie: otherCookie, origin: d.url },
    });
    assert.equal(hijacked.status, 400);
    // A session cookie without the dashboard page's key answers nothing.
    const bare = await d.httpFetch('/oauth/authorize', {
      method: 'POST',
      redirect: 'manual',
      ...form({ request: id, decision: 'approve', role: 'admin' }),
      headers: { ...form({}).headers, cookie, origin: d.url },
    });
    assert.equal(bare.status, 401);
    assert.equal(bare.headers.get('location'), null);
    assert.match(html, /<input type="hidden" name="page_key" \/>/);
    assert.match(html, /src="\/ui\/js\/consent-key\.mjs"/);
    const foreign = await d.httpFetch('/oauth/authorize', {
      method: 'POST',
      redirect: 'manual',
      ...form({ request: id, decision: 'approve' }),
      headers: {
        ...form({}).headers,
        cookie,
        origin: 'https://evil.example',
      },
    });
    assert.equal(foreign.status, 403);
    const opaque = await d.httpFetch('/oauth/authorize', {
      method: 'POST',
      redirect: 'manual',
      ...form({ request: id, decision: 'approve' }),
      headers: { ...form({}).headers, cookie, origin: 'null' },
    });
    assert.equal(opaque.status, 403, 'an opaque origin is still refused');

    const denied = await consent(authorizeUrl(body.client_id), {
      decision: 'deny',
    });
    assert.equal(denied.searchParams.get('error'), 'access_denied');
  });

  it('connects no client on a passkey used too long ago, and goes on once it was used again', async () => {
    // From an address of its own: the others use up the limit of this one.
    const registered = await d.daemon.server.app.inject({
      method: 'POST',
      url: '/oauth/register',
      remoteAddress: '203.0.113.77',
      payload: {
        client_name: 'Late Client',
        redirect_uris: [REDIRECT],
        token_endpoint_auth_method: 'none',
      },
    });
    const body = registered.json();
    const url = authorizeUrl(body.client_id);
    const fresh = await fetch(url, { headers: { cookie } });
    const html = await fresh.text();
    const id = /name="request" value="([^"]+)"/.exec(html)?.[1] ?? '';
    /**
     * @param {string} decision - What the person answers
     * @returns {Promise<Response>} The response to the decision.
     */
    const answer = decision =>
      d.httpFetch('/oauth/authorize', {
        method: 'POST',
        redirect: 'manual',
        ...form({
          request: id,
          decision,
          role: 'admin',
          page_key: pageKey(cookie),
          ...ticked(html),
        }),
        headers: { ...form({}).headers, cookie, origin: d.url },
      });

    await ageSessions(d, 11 * MINUTE_MS);
    const page = await fetch(url, { headers: { cookie } });
    const shown = await page.text();
    assert.match(shown, /Confirm with your passkey/);
    assert.match(shown, /href="\/#\/confirm"/);
    assert.doesNotMatch(shown, /name="request"/, 'no consent form yet');
    const late = await answer('approve');
    assert.equal(late.status, 200);
    const told = await late.text();
    assert.match(told, /approve again/);
    const [granted] = await d.services.audit.list({
      action: 'oauth.authorize',
      limit: 1,
    });
    assert.notEqual(granted?.target, body.client_id);

    // The confirmation gives the session a new id.
    const [owner] = await d.services.people.withRoles(['owner']);
    const renewed = await d.services.webSessions.confirm(
      cookie.split('=')[1] ?? '',
      { personId: owner?.id ?? '', ttlMs: 60 * MINUTE_MS }
    );
    cookie = `${SESSION_COOKIE_INSECURE}=${renewed?.sessionId}`;
    const approved = await answer('approve');
    assert.equal(approved.status, 302, 'the same page still answers');
    await approved.body?.cancel();
  });

  it('keeps a grant with switches where no older version looks, and ends it with its mark', async () => {
    // From an address of its own: the others use up the limit of this one.
    const registered = await d.daemon.server.app.inject({
      method: 'POST',
      url: '/oauth/register',
      remoteAddress: '203.0.113.78',
      payload: {
        client_name: 'Switched',
        redirect_uris: [REDIRECT],
        token_endpoint_auth_method: 'none',
      },
    });
    const body = registered.json();
    const pair = pkce();
    const url = authorizeUrl(body.client_id, {
      code_challenge: pair.challenge,
    });
    const page = await fetch(url, { headers: { cookie } });
    const html = await page.text();
    const id = consentId(html) ?? '';
    const empty = await d.httpFetch('/oauth/authorize', {
      method: 'POST',
      redirect: 'manual',
      ...form({
        request: id,
        decision: 'approve',
        page_key: pageKey(cookie),
      }),
      headers: { ...form({}).headers, cookie, origin: d.url },
    });
    assert.equal(empty.status, 400);
    const told = await empty.text();
    assert.match(told, /Nothing was ticked/);

    const answered = await answerConsent(page, html, id, {
      fields: { 'allow_queue:write': 'on' },
    });
    assert.equal(answered.status, 302);
    const back = new URL(answered.headers.get('location') ?? '');
    await answered.body?.cancel();
    const code = back.searchParams.get('code') ?? '';
    const kv = d.services.kv;
    const older = ['oauth.codes', 'oauth.refresh'];
    const codes = await kv.keys('oauth.codes');
    assert.ok(!codes.includes(sha256(code)));

    const issued = await token({
      grant_type: 'authorization_code',
      code,
      code_verifier: pair.verifier,
      client_id: body.client_id,
    });
    assert.equal(issued.status, 200, JSON.stringify(issued.body));
    assert.match(issued.body.scope, /queue:write/);
    const held = sha256(issued.body.refresh_token);

    for (const namespace of older) {
      const keys = await kv.keys(namespace);
      assert.ok(!keys.includes(held), namespace);
    }

    const access = await d.services.tokens.verify(issued.body.access_token);
    assert.deepEqual(access?.permissions, []);
    assert.ok(access?.access?.includes('queue:write'));

    const renewed = await token({
      grant_type: 'refresh_token',
      refresh_token: issued.body.refresh_token,
      client_id: body.client_id,
    });
    assert.equal(renewed.status, 200, JSON.stringify(renewed.body));

    // What a restore by an older version does: it empties the namespaces it
    // knows, and keeps the others as they are.
    const known = await kv.keys('oauth.refresh');

    for (const key of known) {
      await kv.delete('oauth.refresh', key);
    }

    const ended = await token({
      grant_type: 'refresh_token',
      refresh_token: renewed.body.refresh_token,
      client_id: body.client_id,
    });
    assert.equal(ended.status, 400);
    assert.equal(ended.body.error, 'invalid_grant');
  });

  it('removes a client and every token it holds', async () => {
    const { body } = await register({ client_name: 'Doomed' });
    const pair = pkce();
    const back = await consent(
      authorizeUrl(body.client_id, { code_challenge: pair.challenge })
    );
    const issued = await token({
      grant_type: 'authorization_code',
      code: back.searchParams.get('code') ?? '',
      code_verifier: pair.verifier,
      client_id: body.client_id,
    });
    const removed = await d.adminFetch(
      `/api/v1/mcp/clients/${body.client_id}`,
      {
        method: 'DELETE',
      }
    );
    assert.equal(removed.status, 204);
    const refused = await d.httpFetch('/mcp', {
      method: 'POST',
      token: issued.body.access_token,
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(refused.status, 401);
    const missing = await d.adminFetch(
      `/api/v1/mcp/clients/${body.client_id}`,
      {
        method: 'DELETE',
      }
    );
    assert.equal(missing.status, 404);
  });
  it('refuses a parameter sent twice in a form, as RFC 6749 §3.1 asks', async () => {
    const { clientId } = await signInClient();
    const twice = await postForm(
      '/oauth/token',
      `grant_type=authorization_code&code=a&code=b&code_verifier=${'v'.repeat(43)}&client_id=${clientId}`
    );
    assert.equal(twice.status, 400);
    const answer = await twice.json();
    assert.equal(answer.error, 'invalid_request');
    assert.match(answer.error_description, /code/);
    const revoke = await postForm(
      '/oauth/revoke',
      `token=a&token=b&client_id=${clientId}`
    );
    assert.equal(revoke.status, 400);
    const revokeAnswer = await revoke.json();
    assert.equal(revokeAnswer.error, 'invalid_request');
  });

  it('accepts a loopback redirect URI on any port, and nothing else that differs', async () => {
    const nativeId = await addClient();
    const body = { client_id: nativeId };
    const ephemeral = 'http://127.0.0.1:53111/callback';
    const pair = pkce();
    const back = await consent(
      authorizeUrl(body.client_id, {
        redirect_uri: ephemeral,
        code_challenge: pair.challenge,
      })
    );
    assert.equal(back.origin + back.pathname, ephemeral);
    const issued = await token({
      grant_type: 'authorization_code',
      code: back.searchParams.get('code') ?? '',
      code_verifier: pair.verifier,
      client_id: body.client_id,
      redirect_uri: ephemeral,
    });
    assert.equal(issued.status, 200, JSON.stringify(issued.body));

    const hostedId = await addClient('Hosted', ['https://app.example/cb']);
    const hosted = { client_id: hostedId };
    for (const [clientId, redirect] of [
      [body.client_id, 'http://127.0.0.1:53111/other'],
      [body.client_id, 'http://localhost:53111/callback'],
      [hosted.client_id, 'https://app.example:8443/cb'],
    ]) {
      const refused = await fetch(
        authorizeUrl(clientId, { redirect_uri: redirect }),
        { headers: { cookie } }
      );
      assert.equal(refused.status, 400, redirect);
      await refused.body?.cancel();
    }
  });

  it('never offers admin first, whatever the client asks for', async () => {
    const clientId = await addClient();
    const body = { client_id: clientId };
    for (const scope of [
      'admin',
      'observer',
      'observer admin',
      'operator observer',
      '',
    ]) {
      const page = await fetch(authorizeUrl(body.client_id, { scope }), {
        headers: { cookie },
      });
      const html = await page.text();
      assert.match(html, /name="allow_owner"/);
      // Ticked are the reads anybody holds, and nothing else: not the owner
      // switch, no write, and no read that takes a permission.
      assert.deepEqual(
        [...html.matchAll(/name="allow_([a-z:-]+)" checked/g)].map(
          match => match[1]
        ),
        [
          'jobs:read',
          'queue:read',
          'requests:read',
          'approvals:read',
          'activity:read',
          'memory:read',
          'machines:read',
          'projects:read',
          'settings:read',
          'people:read',
        ]
      );
    }
  });

  it('ignores a forged role and leaves unchecked permissions out', async () => {
    const approver = await d.services.people.create({
      name: 'Approver',
      roles: ['approver'],
    });
    const {
      headers: { cookie: theirs },
    } = await testSession(d.services, {
      credentialId: 'cred-approver',
      userLabel: 'phone',
      personId: approver.id,
      publicKey: new Uint8Array([1]),
    });
    const clientId = await addClient('Approver Client');
    const page = await fetch(authorizeUrl(clientId, { scope: 'operator' }), {
      headers: { cookie: theirs },
    });
    const html = await page.text();
    const offered = [...html.matchAll(/name="role" value="(\w+)"/g)].map(
      match => match[1]
    );
    assert.deepEqual(offered, []);
    assert.match(html, /name="allow_queue:write"/);
    assert.doesNotMatch(html, /name="allow_owner"/);
    const id = consentId(html) ?? '';
    const answered = await answerConsent(page, html, id, {
      as: theirs,
      role: 'admin',
    });
    assert.equal(answered.status, 302);
    await answered.body?.cancel();
    const [granted] = await d.services.audit.list({
      action: 'oauth.authorize',
    });
    assert.equal(granted?.target, clientId);
    assert.equal(granted?.data.role, 'observer');
    assert.deepEqual(granted?.data.permissions, []);
  });

  it('takes a grant down to observer when its person stops being an owner, and ends it when they are removed', async () => {
    const second = await d.services.people.create({
      name: 'Second Owner',
      roles: ['owner'],
    });
    const {
      headers: { cookie: theirs },
    } = await testSession(d.services, {
      credentialId: 'cred-second',
      userLabel: 'tablet',
      personId: second.id,
      publicKey: new Uint8Array([2]),
    });
    const clientId = await addClient('Second Client');
    const pair = pkce();
    const page = await fetch(
      authorizeUrl(clientId, { code_challenge: pair.challenge }),
      { headers: { cookie: theirs } }
    );
    const html = await page.text();
    const id = consentId(html) ?? '';
    const answered = await answerConsent(page, html, id, {
      as: theirs,
      legacy: true,
    });
    assert.equal(answered.status, 302);
    await answered.body?.cancel();
    const back = new URL(answered.headers.get('location') ?? '');
    const issued = await token({
      grant_type: 'authorization_code',
      code: back.searchParams.get('code') ?? '',
      code_verifier: pair.verifier,
      client_id: clientId,
    });
    assert.equal(issued.body.scope, 'operator');

    await d.services.people.update(second.id, { roles: ['approver'] });
    const revokedAtOnce = await d.services.tokens.verify(
      issued.body.access_token
    );
    assert.equal(revokedAtOnce, null, 'the operator token ends at once');
    const demoted = await token({
      grant_type: 'refresh_token',
      refresh_token: issued.body.refresh_token,
      client_id: clientId,
    });
    assert.equal(demoted.status, 200, JSON.stringify(demoted.body));
    assert.equal(demoted.body.scope, 'observer');
    const verified = await d.services.tokens.verify(demoted.body.access_token);
    assert.equal(verified?.role, 'observer');

    await d.services.people.remove(second.id);
    const gone = await d.services.tokens.verify(demoted.body.access_token);
    assert.equal(gone, null, 'the observer token ends at once too');
    const removed = await token({
      grant_type: 'refresh_token',
      refresh_token: demoted.body.refresh_token,
      client_id: clientId,
    });
    assert.equal(removed.status, 400);
    assert.equal(removed.body.error, 'invalid_grant');
  });

  it('ends the grant of a person limited to some projects since, and allows a new scoped sign-in', async () => {
    const project = await createProject(d.services, 'scoped-demo');
    const member = await d.services.people.create({
      name: 'Member',
      roles: ['member'],
    });
    const {
      headers: { cookie: theirs },
    } = await testSession(d.services, {
      credentialId: 'cred-member',
      userLabel: 'desk',
      personId: member.id,
      publicKey: new Uint8Array([3]),
    });
    const clientId = await addClient('Member Client');
    const pair = pkce();
    const page = await fetch(
      authorizeUrl(clientId, { code_challenge: pair.challenge }),
      { headers: { cookie: theirs } }
    );
    const html = await page.text();
    const id = consentId(html) ?? '';
    const answered = await answerConsent(page, html, id, {
      as: theirs,
      legacy: true,
      role: 'observer',
    });
    assert.equal(answered.status, 302);
    await answered.body?.cancel();
    const back = new URL(answered.headers.get('location') ?? '');
    const issued = await token({
      grant_type: 'authorization_code',
      code: back.searchParams.get('code') ?? '',
      code_verifier: pair.verifier,
      client_id: clientId,
    });
    assert.equal(issued.body.scope, 'observer');

    await d.services.people.update(member.id, {
      permissions: {
        actions: ['ask'],
        projects: [project.name],
        chats: ['dm'],
        channels: null,
      },
    });
    const ended = await d.services.tokens.verify(issued.body.access_token);
    assert.equal(ended, null, 'its access token ends at once');
    const limited = await token({
      grant_type: 'refresh_token',
      refresh_token: issued.body.refresh_token,
      client_id: clientId,
    });
    assert.equal(limited.status, 400);
    assert.equal(limited.body.error, 'invalid_grant');

    const next = pkce();
    const page2 = await fetch(
      authorizeUrl(clientId, { code_challenge: next.challenge }),
      {
        headers: { cookie: theirs },
      }
    );
    const text = await page2.text();
    assert.equal(page2.status, 200);
    assert.doesNotMatch(text, /name="allow_queue:write"/);
  });

  it('keeps only checked permissions over OAuth refresh and follows project changes', async () => {
    const writer = await d.services.people.create({
      name: 'Writer',
      groups: [{ group: 'write', projects: ['scoped-demo'] }],
    });
    const {
      headers: { cookie: as },
    } = await testSession(d.services, {
      credentialId: 'cred-writer',
      userLabel: 'desk',
      personId: writer.id,
      publicKey: new Uint8Array([5]),
    });
    const clientId = await addClient('Writer Client');
    const pair = pkce();
    const page = await fetch(
      authorizeUrl(clientId, { code_challenge: pair.challenge }),
      { headers: { cookie: as } }
    );
    const html = await page.text();
    assert.match(html, /name="allow_queue:write"/);
    assert.doesNotMatch(html, /name="allow_owner"/);
    const answered = await answerConsent(page, html, consentId(html) ?? '', {
      as,
      role: 'personal',
      fields: { 'allow_queue:write': 'on', allow_owner: 'on' },
    });
    const back = new URL(answered.headers.get('location') ?? '');
    const issued = await token({
      grant_type: 'authorization_code',
      code: back.searchParams.get('code') ?? '',
      code_verifier: pair.verifier,
      client_id: clientId,
    });
    assert.equal(issued.status, 200);
    const renewed = await token({
      grant_type: 'refresh_token',
      refresh_token: issued.body.refresh_token,
      client_id: clientId,
    });
    assert.equal(renewed.status, 200);
    const scope = renewed.body.scope.split(' ');
    assert.equal(scope[0], 'observer');
    assert.deepEqual(
      scope.filter((/** @type {string} */ item) => !item.endsWith(':read')),
      ['observer', 'queue:write']
    );
    const client = await connect(d.url, renewed.body.access_token);
    const list = await client.listTools();
    const names = new Set(list.tools.map(tool => tool.name));
    assert.ok(names.has('queue_enqueue'));
    assert.ok(
      !names.has('post_request') && !names.has('node_set_capabilities')
    );
    await d.services.people.update(writer.id, {
      groups: [{ group: 'read', projects: null }],
    });
    const afterChange = await client.listTools();
    assert.ok(!afterChange.tools.some(tool => tool.name === 'queue_enqueue'));
    await client.close();
  });

  it('revokes the whole grant when a used code or refresh token comes back', async () => {
    const first = await signInClient();
    const replayed = await token({
      grant_type: 'authorization_code',
      code: first.code,
      code_verifier: first.verifier,
      client_id: first.clientId,
    });
    assert.equal(replayed.body.error, 'invalid_grant');
    const firstStatus = await mcpStatus(first.tokens.access_token);
    assert.equal(firstStatus, 401, 'the tokens the code gave are revoked');
    const dead = await token({
      grant_type: 'refresh_token',
      refresh_token: first.tokens.refresh_token,
      client_id: first.clientId,
    });
    assert.equal(dead.body.error, 'invalid_grant');

    const second = await signInClient({ clientId: first.clientId });
    const rotated = await token({
      grant_type: 'refresh_token',
      refresh_token: second.tokens.refresh_token,
      client_id: second.clientId,
    });
    assert.equal(rotated.status, 200);
    const live = await mcpStatus(rotated.body.access_token);
    assert.equal(live, 200);
    const stolen = await token({
      grant_type: 'refresh_token',
      refresh_token: second.tokens.refresh_token,
      client_id: second.clientId,
    });
    assert.equal(stolen.body.error, 'invalid_grant');
    const ended = await mcpStatus(rotated.body.access_token);
    assert.equal(
      ended,
      401,
      'reuse of a replaced refresh token ends the live access token'
    );
    const latest = await token({
      grant_type: 'refresh_token',
      refresh_token: rotated.body.refresh_token,
      client_id: second.clientId,
    });
    assert.equal(latest.body.error, 'invalid_grant', 'and its refresh token');
    const replays = await d.services.audit.list({ action: 'oauth.replay' });
    assert.deepEqual(replays.map(entry => entry.data.kind).toSorted(), [
      'code',
      'refresh',
    ]);

    const other = await signInClient();
    const third = await signInClient({ clientId: first.clientId });
    const foreign = await token({
      grant_type: 'refresh_token',
      refresh_token: third.tokens.refresh_token,
      client_id: other.clientId,
    });
    assert.equal(foreign.body.error, 'invalid_grant');
    const thirdStatus = await mcpStatus(third.tokens.access_token);
    assert.equal(
      thirdStatus,
      401,
      "another client presenting one's refresh token ends the grant"
    );
  });

  it('revokes the grant when a refresh token comes back while its first use is under way', async () => {
    const signed = await signInClient();
    const store = createOAuthStore(d.daemon.ctx);
    const client = await store.getClient(signed.clientId);
    assert.ok(client);
    const deps = { services: d.services, store, clock: d.daemon.ctx.clock };
    const fields = /** @type {any} */ ({
      grant_type: 'refresh_token',
      refresh_token: signed.tokens.refresh_token,
    });
    /**
     * Presents the token again, and returns what it was refused with.
     *
     * @returns {Promise<unknown>} The error
     */
    const presentAgain = async () => {
      try {
        await refreshGrant(deps, client, fields);
      } catch (error) {
        return error;
      }

      return null;
    };
    /** @type {Promise<unknown> | null} */
    let replay = null;
    // The copy comes back once the first use took the token, before it
    // went on: the gap a mark written after the take left open.
    const paused = {
      ...store,
      /**
       * @param {string} value
       * @returns {ReturnType<typeof store.takeRefresh>}
       */
      takeRefresh: async value => {
        const taken = await store.takeRefresh(value);
        replay = presentAgain();
        await replay;

        return taken;
      },
    };

    await assert.rejects(
      refreshGrant({ ...deps, store: paused }, client, fields),
      { error: 'invalid_grant' }
    );

    const refused = /** @type {any} */ (await replay);
    assert.equal(refused?.error, 'invalid_grant');
    const replays = await d.services.audit.list({ action: 'oauth.replay' });
    assert.ok(
      replays.some(
        entry =>
          entry.target === signed.clientId && entry.data.kind === 'refresh'
      ),
      'the replay is caught'
    );
    const status = await mcpStatus(signed.tokens.access_token);
    assert.equal(status, 401);
  });

  it('ends a grant whose approver is removed before its code is redeemed, and refuses a passkey of nobody', async () => {
    /**
     * The cookie of a new session of a new passkey of a person.
     *
     * @param {string} credentialId - The passkey
     * @param {string} personId - Whose it is
     * @returns {Promise<string>} The cookie
     */
    const sessionCookie = async (credentialId, personId) => {
      const {
        headers: { cookie: value },
      } = await testSession(d.services, {
        credentialId,
        userLabel: credentialId,
        personId,
        publicKey: new Uint8Array([4]),
      });

      return value;
    };
    const owner = await d.services.people.create({
      name: 'Brief Owner',
      roles: ['owner'],
    });
    const theirs = await sessionCookie('cred-brief', owner.id);
    const clientId = await addClient('Brief Client');
    const pair = pkce();
    const page = await fetch(
      authorizeUrl(clientId, { code_challenge: pair.challenge }),
      { headers: { cookie: theirs } }
    );
    const html = await page.text();
    const id = consentId(html) ?? '';
    const answered = await answerConsent(page, html, id, { as: theirs });
    assert.equal(answered.status, 302);
    await answered.body?.cancel();
    const back = new URL(answered.headers.get('location') ?? '');
    await d.services.people.remove(owner.id);
    const late = await token({
      grant_type: 'authorization_code',
      code: back.searchParams.get('code') ?? '',
      code_verifier: pair.verifier,
      client_id: clientId,
    });
    assert.equal(late.status, 400);
    assert.match(late.body.error_description, /was removed/);

    // A passkey a member on an older version stored, without a person.
    const holder = await d.services.people.create({ name: 'Holder' });
    const nobody = await sessionCookie('cred-nobody', holder.id);
    const older = openStore({ driver: 'sqlite', path: d.daemon.ctx.paths.db });
    try {
      await older.run(
        'UPDATE webauthn_credentials SET person_id = NULL WHERE id = ?',
        ['cred-nobody']
      );
    } finally {
      await older.close();
    }
    const refused = await fetch(authorizeUrl(clientId), {
      headers: { cookie: nobody },
    });
    const text = await refused.text();
    assert.equal(refused.status, 403);
    assert.match(text, /belongs to nobody/);
    assert.doesNotMatch(text, /name="request"/);
  });

  it("ends a client's session when it signs in again with another role", async () => {
    const asAdmin = await signInClient({ role: 'admin' });
    const session = await openSession(asAdmin.tokens.access_token);
    const kept = await rpc(
      asAdmin.tokens.access_token,
      { id: 2, method: 'tools/list' },
      session
    );
    assert.equal(kept.status, 200);
    assert.match(kept.text, /audit_list/);

    const asOperator = await signInClient({
      clientId: asAdmin.clientId,
      role: 'operator',
    });
    const lowered = await rpc(
      asOperator.tokens.access_token,
      { id: 3, method: 'tools/list' },
      session
    );
    assert.equal(
      lowered.status,
      404,
      "the admin session is not the operator grant's"
    );
  });

  it("keeps a client's requests together across a refresh, and two clients of one name apart", async () => {
    await createProject(d.services, 'demo');
    const one = await signInClient({ name: 'Twin' });
    const two = await signInClient({ name: 'Twin' });
    const first = await connect(d.url, one.tokens.access_token);
    const second = await connect(d.url, two.tokens.access_token);
    try {
      const posted = await ok(first, 'post_request', {
        title: 'status?',
        text: 'what runs',
      });
      const refreshed = await token({
        grant_type: 'refresh_token',
        refresh_token: one.tokens.refresh_token,
        client_id: one.clientId,
      });
      const again = await connect(d.url, refreshed.body.access_token);
      try {
        const mine = await ok(again, 'my_requests', {});
        assert.deepEqual(
          mine.data.requests.map((/** @type {any} */ item) => item.id),
          [posted.data.id]
        );
        const theirs = await ok(second, 'my_requests', {});
        assert.equal(theirs.data.requests.length, 0);

        const job = await d.services.queue.enqueue(
          { project: 'demo', title: 'one job', prompt: 'p' },
          { by: 'test' }
        );
        const asked = await ok(again, 'queue_cancel', { id: job.id });
        assert.equal(asked.data.status, 'pending');
        const tools = await again.listTools();
        assert.equal(
          tools.tools.some(tool => tool.name === 'approval_approve'),
          false
        );
        const refused = await d.httpFetch(
          `/api/v1/approvals/${asked.data.ref}/approve`,
          {
            method: 'POST',
            token: refreshed.body.access_token,
          }
        );
        assert.equal(refused.status, 401);
        const approved = await d.httpFetch(
          `/api/v1/approvals/${asked.data.ref}/approve`,
          { method: 'POST', headers: { ...signedIn(cookie), origin: d.url } }
        );
        assert.equal(approved.status, 200);
        const borrowed = await call(second, 'queue_cancel', {
          id: job.id,
          approval_ref: asked.data.ref,
        });
        assert.equal(borrowed.isError, true);
        assert.match(borrowed.text, /requested by someone else/);
        const spent = await ok(again, 'queue_cancel', {
          id: job.id,
          approval_ref: asked.data.ref,
        });
        assert.equal(spent.data.job.state, 'cancelled');
        const [audited] = await d.services.audit.list({
          action: 'job.cancel',
        });
        assert.ok(audited);
        assert.equal(audited.actor, `token:oauth:Twin (${one.clientId})`);
        assert.equal(
          /** @type {any} */ (audited.data).oauthClient,
          one.clientId
        );
      } finally {
        await again.close();
      }
    } finally {
      await first.close();
      await second.close();
    }
  });

  it('keeps what a client asked to confirm its own across a refresh, and apart from another client of one name', async () => {
    const one = await signInClient({ name: 'Patient' });
    const two = await signInClient({ name: 'Patient' });
    const first = await connect(d.url, one.tokens.access_token);
    const asked = await ok(first, 'queue_clear', {});
    const withdrawn = await ok(first, 'queue_clear', {});
    await first.close();
    assert.equal(asked.data.status, 'pending');
    const approved = await d.httpFetch(
      `/api/v1/approvals/${asked.data.ref}/approve`,
      { method: 'POST', headers: { ...signedIn(cookie), origin: d.url } }
    );
    assert.equal(approved.status, 200);

    const refreshed = await token({
      grant_type: 'refresh_token',
      refresh_token: one.tokens.refresh_token,
      client_id: one.clientId,
    });
    assert.equal(refreshed.status, 200);
    const again = await connect(d.url, refreshed.body.access_token);
    const other = await connect(d.url, two.tokens.access_token);
    try {
      for (const ref of [asked.data.ref, withdrawn.data.ref]) {
        const refused = await call(other, 'approval_cancel', { ref });
        assert.equal(refused.isError, true);
        assert.match(refused.text, /requested by someone else/);
      }
      const borrowed = await call(other, 'queue_clear', {
        approval_ref: asked.data.ref,
      });
      assert.equal(borrowed.isError, true);
      assert.match(borrowed.text, /requested by someone else/);

      const cancelled = await ok(again, 'approval_cancel', {
        ref: withdrawn.data.ref,
      });
      assert.equal(cancelled.data.approval.state, 'cancelled');
      const done = await call(again, 'queue_clear', {
        approval_ref: asked.data.ref,
      });
      assert.equal(done.isError, false, done.text);
      assert.doesNotMatch(done.text, /pending|nothing was done/);
    } finally {
      await again.close();
      await other.close();
    }
  });

  /**
   * Refreshes with a sign-in's refresh token.
   *
   * @param {{ clientId: string, tokens: any }} signed - The sign-in
   * @returns {ReturnType<typeof token>} The answer
   */
  const renew = ({ clientId, tokens }) =>
    token({
      grant_type: 'refresh_token',
      refresh_token: tokens.refresh_token,
      client_id: clientId,
    });

  /**
   * Revokes an access token as a person does on the dashboard or with the CLI.
   *
   * @param {string} bearer - The access token
   * @returns {Promise<void>}
   */
  const revokeById = async bearer => {
    const id = /^vsp_([a-z]+_[0-9a-z]+)_/.exec(bearer)?.[1];
    const revoked = await d.adminFetch(`/api/v1/tokens/${id}`, {
      method: 'DELETE',
    });
    assert.equal(revoked.status, 204);
  };

  /**
   * Checks that nothing of a sign-in works any more.
   *
   * @param {{ clientId: string, tokens: any }} signed - The sign-in
   * @returns {Promise<void>}
   */
  const assertSignedOut = async signed => {
    const status = await mcpStatus(signed.tokens.access_token);
    assert.equal(status, 401, 'the access token is refused');
    const refused = await renew(signed);
    assert.equal(refused.status, 400, 'and the refresh token');
    assert.equal(refused.body.error, 'invalid_grant');
  };

  it('ends a sign-in for good when its access token is revoked, and no other', async () => {
    const first = await signInClient();
    const again = await signInClient({ clientId: first.clientId });
    const other = await signInClient();

    await revokeById(first.tokens.access_token);

    await assertSignedOut(first);
    for (const signed of [again, other]) {
      const status = await mcpStatus(signed.tokens.access_token);
      assert.equal(status, 200);
      const renewed = await renew(signed);
      assert.equal(renewed.status, 200);
    }

    const anew = await signInClient({ clientId: first.clientId });
    const status = await mcpStatus(anew.tokens.access_token);
    assert.equal(status, 200, 'approved again, it signs in again');
  });

  it('ends a sign-in whose revoked access token was replaced meanwhile', async () => {
    const signed = await signInClient();
    const renewed = await renew(signed);
    assert.equal(renewed.status, 200);

    await revokeById(signed.tokens.access_token);

    await assertSignedOut({ ...signed, tokens: renewed.body });
  });

  it('drops the codes that wait for a client of the person whose token is revoked', async () => {
    const signed = await signInClient();
    const otherId = await addClient('Waiting Client');
    const waiting = [];
    for (const clientId of [signed.clientId, otherId]) {
      const pair = pkce();
      const back = await consent(
        authorizeUrl(clientId, { code_challenge: pair.challenge })
      );
      waiting.push({
        grant_type: 'authorization_code',
        code: back.searchParams.get('code') ?? '',
        code_verifier: pair.verifier,
        client_id: clientId,
      });
    }
    const [own, others] = waiting;
    assert.ok(own && others);

    await revokeById(signed.tokens.access_token);

    const refused = await token(own);
    assert.equal(refused.status, 400);
    assert.equal(refused.body.error, 'invalid_grant');
    const kept = await token(others);
    assert.equal(kept.status, 200, 'another client keeps its code');
  });

  it('drops OAuth state that expired every hour while the module runs', async t => {
    const store = createOAuthStore(d.daemon.ctx);
    await store.saveClient({
      id: 'oc_forgotten',
      name: 'Forgotten',
      redirectUris: [REDIRECT],
      authMethod: 'none',
      secretHash: null,
      createdAt: 0,
      lastUsedAt: null,
    });
    t.mock.timers.enable({ apis: ['setInterval'] });
    const module = createMcpModule();
    await module.start?.(d.daemon.ctx);
    t.mock.timers.tick(OAUTH_SWEEP_MS);
    let left = await store.getClient('oc_forgotten');
    for (let tries = 0; left && tries < 100; tries += 1) {
      await new Promise(resolve => setImmediate(resolve));
      left = await store.getClient('oc_forgotten');
    }
    await module.stop?.();
    assert.equal(left, null);
  });
});
