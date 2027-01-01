import assert from 'node:assert/strict';
import { after, before, describe, it, mock } from 'node:test';

import { TOKEN_ROLES } from '#services/constants.mjs';

/** @import { ZodType } from 'zod' */
/** @import { Role } from '#api/types.d.ts' */
/** @import { Operation } from '../types.d.ts' */

/**
 * @typedef {object} Check
 * @property {ZodType} schema - The schema an input was checked with
 * @property {string} what - What the code called the input
 * @property {boolean} ok - Whether the schema took it
 */

/**
 * Each schema a route or the service behind it checked an input with.
 *
 * @type {Check[]}
 */
const checked = [];

/**
 * Records a check, which a parser that throws leaves refused.
 *
 * @template T
 * @param {ZodType} schema - The schema
 * @param {string} what - What the code called the input
 * @param {() => T} parse - Checks the input with it
 * @returns {T} What the parser returned
 */
const record = (schema, what, parse) => {
  const check = { schema, what, ok: false };

  checked.push(check);

  const parsed = parse();

  check.ok = parsed !== null;

  return parsed;
};

const utils = await import('#core/validation.mjs');
const forms = await import('#api/auth/oauth/forms.mjs');

// Mocked before anything loads the routes or the services, so the routes'
// `validate`, which delegates to it, and the services' own checks are this
// one.
mock.module('#core/validation.mjs', {
  namedExports: {
    ...utils,
    /** @type {typeof utils.parseInput} */
    parseInput: (schema, value, what) =>
      record(schema, what ?? 'input', () =>
        utils.parseInput(schema, value, what)
      ),
  },
});

// The OAuth endpoints check their parameters here instead, so that they
// answer in OAuth's error shape; `readParams` returns null for a refusal.
mock.module('#api/auth/oauth/forms.mjs', {
  namedExports: {
    ...forms,
    /** @type {typeof forms.readParams} */
    readParams: (schema, value) =>
      record(schema, 'input', () => forms.readParams(schema, value)),
    /** @type {typeof forms.parseParams} */
    parseParams: (schema, value) =>
      record(schema, 'input', () => forms.parseParams(schema, value)),
  },
});

const { jsonSchemaOf, pathParamsOf } = await import('../document.mjs');
const { OPERATIONS } = await import('../operations/index.mjs');
const { buildApi } = await import('#test/in-process-api.mjs');
const { allowToken } = await import('#test/allow-token.mjs');

/**
 * @typedef {object} Probe
 * @property {object} [payload] - A JSON body
 * @property {Record<string, string>} [query] - A query
 */

/** The id every path parameter gets; the agent token is scoped to it. */
const ID = 'x';

/** Where the full-power token calls from: the token guard asks where. */
const ADMIN_ADDRESS = '192.0.2.1';

/** A query key no schema knows. */
const UNKNOWN_KEY = 'probe';

/** A JSON body no route's schema takes: they all want an object. */
const REFUSED_BODY = [0];

/**
 * Routes whose handlers start agent CLIs to see what is installed: an
 * allowed caller gets there only with a query the handler refuses first.
 */
const DETECTS = new Set(['listProviders', 'getProvider', 'listProviderModels']);

/** @type {Awaited<ReturnType<typeof buildApi>>} */
let api;

/** @type {Map<Role, string>} */
const tokens = new Map();

let sent = 0;

before(async () => {
  api = await buildApi();

  // An agent token reads its own job, and a node token stands for its node.
  const scopes = { agent: `job:${ID}`, node: 'node:n_test0001' };

  // Every role a token can have, so a new one is checked from the start.
  for (const role of TOKEN_ROLES) {
    const scope = scopes[/** @type {keyof typeof scopes} */ (role)];
    const created = await api.services.tokens.create({
      label: role,
      role,
      ...(scope ? { scope } : {}),
    });

    tokens.set(role, created.token);

    if (role === 'admin') {
      // Allowed where its requests come from, whatever a burst says: the
      // clock does not move, so every request is of one minute.
      await allowToken(
        api.store,
        created.id,
        ADMIN_ADDRESS,
        Number.MAX_SAFE_INTEGER
      );
    }
  }
});

after(() => api[Symbol.asyncDispose]());

/**
 * A query an operation's schema refuses: a key a strict schema does not
 * know, a missing required key, or `x` where a number, flag or choice goes.
 *
 * @param {Operation} op - The operation
 * @returns {Record<string, string> | undefined} The query, or none when the
 * schema takes them all
 */
const refusedQueryOf = op => {
  const { query } = op;

  if (!query) {
    return undefined;
  }

  const names = Object.keys(jsonSchemaOf(query).properties ?? {});

  return [{ [UNKNOWN_KEY]: ID }, ...names.map(name => ({ [name]: ID }))].find(
    candidate => !query.safeParse(candidate).success
  );
};

/**
 * How an allowed caller is sent through a route without changing anything:
 * a read as it is, anything else with a body or query its schema refuses or
 * with the unknown id `x`, which the handler answers only after the guards
 * let the caller in. Undefined when nothing would stop the handler, as for
 * starting the orchestrator.
 *
 * @param {Operation} op - The operation
 * @returns {Probe | undefined} What to send
 */
const probeOf = op => {
  if (op.method === 'GET' && op.produces !== 'sse' && !DETECTS.has(op.id)) {
    return {};
  }

  if (op.body && typeof op.body !== 'string') {
    return { payload: REFUSED_BODY };
  }

  const query = refusedQueryOf(op);

  if (query) {
    return { query };
  }

  // Anyone may call a public route, so it can change nothing that matters.
  return pathParamsOf(op.path).length > 0 || op.roles.length === 0
    ? {}
    : undefined;
};

/**
 * Sends one request, each from its own address so the per-address rate limit
 * never answers in the guards' place. The full-power token sends all of its
 * from one, fewer than the limit.
 *
 * @param {Operation} op - The operation
 * @param {string | undefined} token - A bearer token, or none
 * @param {Probe & { address?: string }} [request] - The body or query, and
 * where it comes from
 * @returns {Promise<number>} The status
 */
const call = async (op, token, { address, ...request } = {}) => {
  sent += 1;

  const response = await api.server.app.inject({
    method: op.method,
    url: op.path.replaceAll(/:\w+/g, ID),
    remoteAddress:
      address ??
      (token === tokens.get('admin')
        ? ADMIN_ADDRESS
        : `10.${sent >> 16}.${(sent >> 8) & 255}.${sent & 255}`),
    headers: token ? { authorization: `Bearer ${token}` } : {},
    ...request,
  });

  return response.statusCode;
};

/** The answer to the unknown id `x`. */
const NOT_FOUND = 404;

/**
 * Operations whose request is checked with the schema they declare, but
 * through nothing the test records: the MCP SDK's transport parses each
 * message with `JSONRPCMessageSchema`, and client registration parses its
 * metadata with `safeParse`, to answer in OAuth's own error shape (RFC 7591
 * §3.2.2).
 */
const CHECKED_ELSEWHERE = new Set(['callMcp', 'registerMcpClient']);

/**
 * Operations whose route takes any object as the body and leaves the rest to
 * the service, which checks it against the stricter schema the reference
 * shows: a settings section.
 */
const STRICTER_BODY = new Set(['replaceSettingsSection']);

/**
 * Whether two schemas take the same input: the same one, or one built
 * again per request, as the usage query is with the clock.
 *
 * @param {ZodType} schema - The schema a route checked with
 * @param {ZodType} declared - One its operation declares
 * @returns {boolean} Whether they match
 */
const sameSchema = (schema, declared) =>
  schema === declared ||
  JSON.stringify(jsonSchemaOf(schema)) ===
    JSON.stringify(jsonSchemaOf(declared));

/**
 * Whether an operation declares a schema its route checked a request with,
 * where the route says it goes: its params, query or body, or any of them
 * when the route names the input otherwise (`channel`, `request`).
 *
 * @param {Operation} op - The operation
 * @param {{ schema: ZodType, what: string }} check - What the route checked
 * @returns {boolean} Whether the operation declares it
 */
const declares = (op, { schema, what }) => {
  if (what === 'body' && STRICTER_BODY.has(op.id)) {
    return true;
  }

  const body = typeof op.body === 'string' ? undefined : op.body;
  const slots = { params: [op.params], query: [op.query], body: [body] };
  const candidates = slots[/** @type {keyof typeof slots} */ (what)] ?? [
    op.params,
    op.query,
    body,
  ];

  return candidates.some(declared => declared && sameSchema(schema, declared));
};

/**
 * The schemas an operation declares, by the part of the request they check.
 *
 * @param {Operation} op - The operation
 * @returns {[string, ZodType][]} Each part and its schema
 */
const declaredOf = op =>
  /** @type {[string, ZodType][]} */ (
    Object.entries({
      params: op.params,
      query: op.query,
      body: typeof op.body === 'string' ? undefined : op.body,
    }).filter(([, schema]) => schema !== undefined)
  );

/**
 * Asserts that the reference shows the schemas a route and its service
 * checked the probes with, and only those: a declared schema nothing checked
 * with is wrong, unless the probe stopped before the route got to it, at a
 * check that refused it or at the unknown id.
 *
 * @param {Operation} op - The operation
 * @param {Check[]} checks - What the route and its service checked
 * @param {number[]} answers - The statuses the allowed callers got
 * @returns {void}
 */
const assertSchemas = (op, checks, answers) => {
  for (const check of checks) {
    assert.ok(
      declares(op, check),
      `the route checks its ${check.what} with a schema the operation does not declare`
    );
  }

  const stopped =
    checks.some(check => !check.ok) || answers.includes(NOT_FOUND);

  for (const [part, declared] of declaredOf(op)) {
    assert.ok(
      stopped ||
        // No caller with a token gets past the guard to a check.
        op.socketOnly ||
        op.sessionOnly ||
        op.ownerOnly ||
        op.personOnly ||
        op.noToken ||
        CHECKED_ELSEWHERE.has(op.id) ||
        checks.some(check => sameSchema(check.schema, declared)),
      `the operation declares a ${part} schema the route never checks with`
    );
  }
};

/** @param {Operation} op - An operation
 * @returns {boolean} Whether a role decides it, not who the caller is */
const goesByRole = op =>
  !(op.sessionOnly || op.ownerOnly || op.personOnly || op.noToken);

describe('who may call each route', () => {
  it('sends an allowed caller through every route but admin-only ones', () => {
    const unsent = OPERATIONS.filter(
      op => !op.hidden && probeOf(op) === undefined
    );

    // Their roles cannot claim too much: any other role is checked refused.
    for (const op of unsent) {
      assert.deepEqual(op.roles, ['admin'], op.id);
    }
  });

  for (const op of OPERATIONS.filter(entry => !entry.hidden)) {
    it(`${op.method} ${op.path}`, async () => {
      const seen = checked.length;
      const probe = probeOf(op);
      // A refused caller gets the same request, so a guard that let it
      // through would not change anything either.
      const request = probe ?? {};
      // A public route's handler may refuse on its own, as a passkey
      // sign-in without an Origin does, but never asks for a token.
      const guarded = op.roles.length === 0 ? [401] : [401, 403];
      const anonymous = await call(op, undefined, request);

      if (op.roles.length > 0) {
        assert.equal(anonymous, 401, 'without a token');
      } else if (probe) {
        assert.ok(!guarded.includes(anonymous), `got ${anonymous}`);
      }

      // `/metrics` answers a role that cannot read as if it had no token.
      const refused = op.loopback ? 401 : 403;

      /** @type {number[]} */
      const answers = [];

      for (const [role, token] of tokens) {
        const allowed = op.roles.length === 0 || op.roles.includes(role);

        if (!allowed || op.socketOnly || !goesByRole(op)) {
          const status = await call(op, token, request);

          assert.equal(status, refused, `${role} was let through`);
        } else if (probe) {
          const status = await call(op, token, probe);

          assert.ok(!guarded.includes(status), `${role} got ${status}`);
          answers.push(status);
        }
      }

      if (op.loopback) {
        const local = await call(op, undefined, { address: '127.0.0.1' });

        assert.ok(![401, 403].includes(local), 'from loopback');
      }

      assertSchemas(op, checked.slice(seen), answers);
    });
  }

  it('saw the routes check their requests', () => {
    assert.ok(checked.length > OPERATIONS.length, `only ${checked.length}`);
  });
});
