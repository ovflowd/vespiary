import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import { z } from 'zod';

import { buildApi } from '#test/in-process-api.mjs';

import { TAG_GROUPS, TAGS } from '../constants.mjs';
import {
  buildOpenApiDocument,
  openApiPath,
  pathParamsOf,
  whoMayCall,
} from '../document.mjs';
import { OPERATIONS } from '../operations/index.mjs';

/** @import { RouteEntry } from '#api/types.d.ts' */

/** @type {Awaited<ReturnType<typeof buildApi>>} */
let api;

before(async () => {
  api = await buildApi();
});

after(() => api[Symbol.asyncDispose]());

/**
 * `METHOD path` of every route the daemon registered, minus the HEAD
 * Fastify adds to each GET.
 *
 * @param {RouteEntry[]} routes - The route table
 * @returns {string[]} The keys
 */
const routeKeys = routes =>
  routes.flatMap(route =>
    route.method
      .filter(method => method !== 'HEAD')
      .map(method => `${method} ${route.url}`)
  );

const BODY_METHODS = new Set(['POST', 'PUT', 'PATCH']);

describe('the API operations', () => {
  it('describe every route the daemon registers, and nothing else', () => {
    const registered = new Set(routeKeys(api.server.routes));
    const described = OPERATIONS.map(op => `${op.method} ${op.path}`);
    const missing = [...registered].filter(key => !described.includes(key));
    const stale = described.filter(key => !registered.has(key));

    assert.deepEqual(
      missing,
      [],
      'add these routes to src/api/openapi/operations, then run node --run docs:api'
    );
    assert.deepEqual(stale, [], 'these operations name no route');
    assert.equal(new Set(described).size, described.length, 'a route twice');
  });

  it('have unique ids, known tags and one-line summaries', () => {
    const ids = OPERATIONS.map(op => op.id);
    const tags = new Set(TAGS.map(tag => tag.name));

    assert.equal(new Set(ids).size, ids.length);

    for (const op of OPERATIONS) {
      assert.ok(tags.has(op.tag), `${op.id}: unknown tag ${op.tag}`);
      assert.match(op.summary, /^[A-Z][^\n]*[^.\s]$/, op.id);
      assert.ok(op.summary.length <= 80, `${op.id}: summary too long`);

      for (const text of [op.summary, op.description ?? '']) {
        assert.doesNotMatch(text, /—/, `${op.id} has an em dash`);
      }
    }
  });

  it('describe every path parameter with a schema', () => {
    for (const op of OPERATIONS.filter(entry => !entry.hidden)) {
      const names = pathParamsOf(op.path);

      if (names.length === 0) {
        assert.equal(op.params, undefined, `${op.id}: params without any`);
        continue;
      }

      assert.ok(op.params, `${op.id}: no params schema`);

      const json = z.toJSONSchema(op.params, { io: 'input' });

      assert.deepEqual(
        Object.keys(json.properties ?? {}).toSorted(),
        names.toSorted(),
        op.id
      );
    }
  });

  it('say what body each POST, PUT and PATCH reads, and none for the rest', () => {
    for (const op of OPERATIONS) {
      if (BODY_METHODS.has(op.method)) {
        assert.notEqual(
          op.body,
          undefined,
          `${op.id}: say its body, or 'none'`
        );
      } else {
        assert.equal(op.body, undefined, `${op.id}: a ${op.method} body`);
      }
    }
  });

  it('put every tag in one sidebar group', () => {
    const grouped = TAG_GROUPS.flatMap(group => group.tags);

    assert.deepEqual(grouped.toSorted(), TAGS.map(tag => tag.name).toSorted());
  });
});

describe('the OpenAPI document', () => {
  const document = buildOpenApiDocument();

  it('has every visible operation once, under its OpenAPI path', () => {
    const visible = OPERATIONS.filter(op => !op.hidden);
    const written = Object.entries(document.paths).flatMap(([path, item]) =>
      Object.keys(item).map(method => `${method.toUpperCase()} ${path}`)
    );

    assert.deepEqual(
      written.toSorted(),
      visible.map(op => `${op.method} ${openApiPath(op.path)}`).toSorted()
    );
  });

  it('says who may call each operation, and needs no sign-in only where none is', () => {
    for (const item of Object.values(document.paths)) {
      for (const operation of Object.values(item)) {
        const op = OPERATIONS.find(entry => entry.id === operation.operationId);

        assert.ok(op);
        assert.ok(String(operation.description).includes(whoMayCall(op)));
        assert.equal(
          JSON.stringify(operation.security) === '[]',
          op.roles.length === 0,
          op.id
        );
      }
    }
  });

  it('marks a JSON body required only when an empty one is refused, and a form always', () => {
    /** @type {any} */
    const paths = document.paths;

    assert.equal(paths['/api/v1/queue'].post.requestBody.required, true);
    assert.equal(paths['/api/v1/queue/clear'].post.requestBody.required, false);
    assert.equal(paths['/oauth/token'].post.requestBody.required, true);
    assert.equal(paths['/oauth/revoke'].post.requestBody.required, true);
  });

  it('gives no body to a success that has none', () => {
    /** @type {any} */
    const paths = document.paths;
    const { responses } = paths['/mcp'].post;

    assert.ok(responses['200'].content);
    assert.equal(responses['202'].content, undefined);
    assert.equal(
      paths['/api/v1/mcp/clients/{id}'].delete.responses['204'].content,
      undefined
    );
  });
});
