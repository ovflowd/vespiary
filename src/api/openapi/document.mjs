import { STATUS_CODES } from 'node:http';

import { z } from 'zod';

import { ERROR_STATUS } from '#core/constants.mjs';
import { VERSION } from '#core/version.mjs';

import { SESSION_COOKIE } from '../constants.mjs';
import { INFO_DESCRIPTION } from './about.mjs';
import {
  FASTIFY_PATH_PARAM,
  MEDIA_TYPES,
  TAG_GROUPS,
  TAGS,
} from './constants.mjs';
import { OPERATIONS } from './operations/index.mjs';

/** @import { OpenApiDocument, Operation, Produces } from './types.d.ts' */

/**
 * A zod schema as JSON Schema for OpenAPI 3.1: the shape a client sends,
 * with what JSON Schema cannot say (transforms, refinements) left open.
 *
 * @param {z.ZodType} schema - The schema
 * @returns {Record<string, unknown>} Its JSON Schema, without `$schema`
 */
export const jsonSchemaOf = schema => {
  const { $schema: _, ...rest } = z.toJSONSchema(schema, {
    io: 'input',
    unrepresentable: 'any',
  });

  return rest;
};

/**
 * Turns a Fastify path into an OpenAPI one: `/jobs/:id` to `/jobs/{id}`.
 *
 * @param {string} path - The Fastify path
 * @returns {string} The OpenAPI path
 */
export const openApiPath = path => path.replaceAll(FASTIFY_PATH_PARAM, '{$1}');

/**
 * The names of a Fastify path's parameters.
 *
 * @param {string} path - The Fastify path
 * @returns {string[]} Its parameters, in order
 */
export const pathParamsOf = path =>
  [...path.matchAll(FASTIFY_PATH_PARAM)].map(match => match[1] ?? '');

/**
 * The properties of an object schema as OpenAPI parameters.
 *
 * @param {z.ZodType | undefined} schema - The params or query schema
 * @param {'path' | 'query'} where - Where the parameters go
 * @returns {Record<string, unknown>[]} The parameters
 */
const parametersOf = (schema, where) => {
  if (!schema) {
    return [];
  }

  const json = jsonSchemaOf(schema);
  const required = new Set(/** @type {string[]} */ (json.required ?? []));
  const properties = /** @type {Record<string, Record<string, unknown>>} */ (
    json.properties ?? {}
  );

  return Object.entries(properties).map(([name, property]) => {
    const { description, ...propertySchema } = property;

    return {
      name,
      in: where,
      required: where === 'path' || required.has(name),
      ...(description === undefined ? {} : { description }),
      schema: propertySchema,
    };
  });
};

/**
 * The request headers of an operation as OpenAPI parameters.
 *
 * @param {Operation['headers']} headers - The headers it reads
 * @returns {Record<string, unknown>[]} The parameters
 */
const headerParametersOf = (headers = []) =>
  headers.map(({ name, description }) => ({
    name,
    in: 'header',
    required: false,
    description,
    schema: { type: 'string' },
  }));

/**
 * The request body: JSON, a form, raw bytes, or none at all.
 *
 * @param {Operation} op - The operation
 * @returns {Record<string, unknown> | undefined} The OpenAPI request body
 */
const requestBodyOf = ({ body, form }) => {
  if (body === undefined || body === 'none') {
    return undefined;
  }

  if (body === 'binary') {
    return {
      required: true,
      content: {
        [MEDIA_TYPES.binary]: {
          schema: { type: 'string', contentMediaType: MEDIA_TYPES.binary },
        },
      },
    };
  }

  // The routes read a missing body as `{}`. An OAuth form's schema takes an
  // empty one as well, so that a missing parameter is refused in OAuth's
  // error shape, but no OAuth endpoint does anything without its form.
  return {
    required: form === true || !body.safeParse({}).success,
    content: {
      [form ? MEDIA_TYPES.form : MEDIA_TYPES.json]: {
        schema: jsonSchemaOf(body),
      },
    },
  };
};

/**
 * The schema of a successful answer of one kind.
 *
 * @param {Produces} kind - What it carries
 * @returns {Record<string, unknown>} Its media type object
 */
const mediaOf = kind =>
  kind === 'json' ? { schema: {} } : { schema: { type: 'string' } };

/**
 * The success and error answers of an operation.
 *
 * @param {Operation} op - The operation
 * @returns {Record<string, unknown>} The OpenAPI responses
 */
const responsesOf = op => {
  const statuses = [op.status ?? 200].flat();
  const kinds = [op.produces ?? 'json'].flat();
  /** @type {Record<string, unknown>} */
  const responses = {};

  for (const status of statuses) {
    const description = STATUS_CODES[status] ?? String(status);
    const content =
      status === 204 || op.empty?.includes(status)
        ? undefined
        : Object.fromEntries(
            kinds.map(kind => [
              MEDIA_TYPES[/** @type {Exclude<Produces, 'none'>} */ (kind)],
              mediaOf(kind),
            ])
          );

    responses[String(status)] = content
      ? { description, content }
      : { description };
  }

  responses.default = {
    $ref: `#/components/responses/${op.oauthErrors ? 'OAuthError' : 'Error'}`,
  };

  for (const status of op.errors ?? []) {
    responses[String(status)] = responses.default;
  }

  return responses;
};

/**
 * What `whoMayCall` adds for people who are limited to some projects, by the
 * operation's `projects`.
 */
const PROJECT_NOTES = {
  none: '',
  scoped:
    ' Somebody who is limited to some projects, and their tokens, get only what is about those projects, and of requests only their own; a job, project, approval or request they may not read answers 404.',
  whole:
    ' Somebody who is limited to some projects is refused (403), and so are their tokens: this covers every project.',
};

/**
 * @param {Operation} op - The operation
 * @returns {string} Who else may call it, after its roles
 */
const besidesRoles = op => {
  const loopback = op.loopback
    ? ', or no token at all from a client on this host'
    : '';
  const action = op.action
    ? `, or a dashboard session or a token of somebody who may \`${op.action}\``
    : '';
  const person = op.person ? `, or a person who ${op.person}` : '';

  return `${loopback}${action}${person}`;
};

/**
 * @param {Operation} op - An operation no token may call
 * @returns {string} Who may
 */
const inPerson = op => {
  if (op.roles.length === 0) {
    return 'No sign-in needed, and no token: one that is sent is refused.';
  }

  const person = op.person ? `, or of a person who ${op.person}` : '';
  const action = op.action ? `, or of somebody who may \`${op.action}\`` : '';

  return `No token may call it. The local socket, or a dashboard session of an owner${action}${person}.`;
};

/**
 * Who may call an operation, in the sentence its description starts with.
 *
 * @param {Operation} op - The operation
 * @returns {string} The sentence
 */
export const whoMayCall = op => {
  if (op.noToken) {
    return `${inPerson(op)}${PROJECT_NOTES[op.projects ?? 'none']}`;
  }

  if (op.roles.length === 0) {
    return 'No sign-in needed.';
  }

  return limitedTo(op) ?? withRoles(op);
};

/**
 * @param {Operation} op - An operation a token may call, if it may at all
 * @returns {string | undefined} Who may, where it is for people, sessions or
 * owners only
 */
const limitedTo = op => {
  if (op.ownerOnly && op.roles.includes('observer')) {
    return 'Any dashboard session or the local owner socket. Bearer tokens are refused.';
  }
  if (op.ownerOnly) {
    return 'Owner dashboard session or local owner socket. Bearer tokens are refused.';
  }
  if (op.sessionOnly && op.roles.includes('observer')) {
    return 'Any dashboard session, and nothing else. Tokens and the unix socket are refused.';
  }
  if (op.sessionOnly && !op.action) {
    return 'An owner dashboard session only. Tokens and the socket are refused.';
  }
  if (op.sessionOnly) {
    return `A dashboard session only, whose person may \`${op.action ?? 'ask'}\` or \`request\`; tokens and the socket are refused.`;
  }

  if (op.personOnly) {
    const who = op.person ?? `may \`${op.action}\` in the project`;

    return `A person who ${who}, on the dashboard or with a token of their own, and the unix socket. A token with a role of its own is refused.`;
  }
};

/**
 * @param {Operation} op - An operation that goes by roles
 * @returns {string} Who may
 */
const withRoles = op => {
  if (op.own) {
    return "Role `admin`, or anybody's dashboard session for what is their own.";
  }

  const roles = op.roles.map(role => `\`${role}\``).join(', ');
  return `Roles: ${roles}${besidesRoles(op)}.${PROJECT_NOTES[op.projects ?? 'none']}`;
};

/**
 * The security requirements of an operation: none for a public one, only
 * a bearer token when no admin may call it, else the document's default.
 *
 * @param {Operation} op - The operation
 * @returns {Record<string, string[]>[] | undefined} The requirements
 */
const securityOf = op => {
  if (op.sessionOnly || op.ownerOnly || (op.noToken && op.roles.length > 0)) {
    return [{ passkeySession: [] }];
  }
  if (op.roles.length === 0) {
    return [];
  }

  return op.roles.includes('admin') ? undefined : [{ bearerToken: [] }];
};

/**
 * One operation as OpenAPI writes it.
 *
 * @param {Operation} op - The operation
 * @returns {Record<string, unknown>} The OpenAPI operation object
 */
const operationObject = op => {
  const parameters = [
    ...parametersOf(op.params, 'path'),
    ...parametersOf(op.query, 'query'),
    ...headerParametersOf(op.headers),
  ];
  const description = [
    op.experimental ? '**Experimental.**' : null,
    whoMayCall(op),
    op.description ?? null,
  ]
    .filter(Boolean)
    .join('\n\n');
  const security = securityOf(op);
  const requestBody = requestBodyOf(op);

  return {
    operationId: op.id,
    tags: [op.tag],
    ...(op.deprecated && { deprecated: true }),
    summary: op.summary,
    description,
    ...(parameters.length > 0 ? { parameters } : {}),
    ...(requestBody ? { requestBody } : {}),
    responses: responsesOf(op),
    ...(security ? { security } : {}),
    'x-vespiary-roles': [...op.roles],
    ...(op.action ? { 'x-vespiary-action': op.action } : {}),
    ...(op.projects ? { 'x-vespiary-projects': op.projects } : {}),
    ...(op.experimental ? { 'x-vespiary-stability': 'experimental' } : {}),
  };
};

/** The shared parts: the two error shapes and the two ways to sign in. */
const COMPONENTS = {
  schemas: {
    Error: {
      type: 'object',
      required: ['error'],
      properties: {
        error: {
          type: 'object',
          required: ['code', 'message'],
          properties: {
            code: { type: 'string', enum: Object.keys(ERROR_STATUS) },
            message: { type: 'string' },
            details: {
              description:
                'What failed, such as the validation issues of an `E_INVALID`.',
            },
          },
        },
      },
    },
    OAuthError: {
      type: 'object',
      required: ['error'],
      properties: {
        error: {
          type: 'string',
          description:
            'The OAuth error code, such as `invalid_request`, `invalid_client` or `invalid_grant`.',
        },
        error_description: { type: 'string' },
      },
    },
  },
  responses: {
    Error: {
      description: 'An error, with the HTTP status of its code.',
      content: {
        [MEDIA_TYPES.json]: { schema: { $ref: '#/components/schemas/Error' } },
      },
    },
    OAuthError: {
      description: "An error in OAuth's shape (RFC 6749 §5.2).",
      content: {
        [MEDIA_TYPES.json]: {
          schema: { $ref: '#/components/schemas/OAuthError' },
        },
      },
    },
  },
  securitySchemes: {
    bearerToken: {
      type: 'http',
      scheme: 'bearer',
      bearerFormat: 'vsp_…',
      description:
        'An API token, from Profile or `vespiary tokens create`. It acts as its person, with what its list allows; one of a machine has a role instead.',
    },
    passkeySession: {
      type: 'apiKey',
      in: 'cookie',
      name: SESSION_COOKIE,
      description:
        "The dashboard's session after a passkey sign-in, with the `admin` role. Over plain HTTP on loopback the cookie is `vsp_session`. It counts only with the `x-vespiary-key` header the dashboard sends beside it. Every change must also send an allowed `Origin`.",
    },
  },
};

/**
 * Builds the OpenAPI 3.1 document of the routes the daemon serves.
 *
 * @returns {OpenApiDocument} The document
 */
export const buildOpenApiDocument = () => {
  /** @type {OpenApiDocument['paths']} */
  const paths = {};

  for (const op of OPERATIONS.filter(entry => !entry.hidden)) {
    const path = openApiPath(op.path);

    paths[path] = {
      ...paths[path],
      [op.method.toLowerCase()]: operationObject(op),
    };
  }

  return {
    openapi: '3.1.1',
    info: {
      title: 'Vespiary API',
      version: VERSION,
      description: INFO_DESCRIPTION,
      license: { name: 'BUSL-1.1', identifier: 'BUSL-1.1' },
    },
    servers: [
      {
        url: 'http://127.0.0.1:7700',
        description: 'A daemon on the default listen address',
      },
    ],
    security: [{ bearerToken: [] }, { passkeySession: [] }],
    tags: TAGS.map(tag => ({ ...tag })),
    'x-tagGroups': TAG_GROUPS.map(group => ({ ...group })),
    paths,
    components: COMPONENTS,
  };
};
