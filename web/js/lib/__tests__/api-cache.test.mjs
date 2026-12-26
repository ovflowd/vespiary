import assert from 'node:assert/strict';
import { it } from 'node:test';

import { api } from '../api.mjs';

/** @import { TestContext } from 'node:test' */

/**
 * Answers like the daemon does for a list: 304 for the current ETag.
 *
 * @param {TestContext} t - The test
 * @param {{ etag: string, status?: number }} state - The current ETag
 * @returns {(string | null)[]} The `If-None-Match` of every request
 */
const daemon = (t, state) => {
  /** @type {(string | null)[]} */
  const asked = [];
  t.mock.method(
    globalThis,
    'fetch',
    async (/** @type {string} */ _url, /** @type {RequestInit} */ init) => {
      const known = new Headers(init.headers).get('if-none-match');
      asked.push(known);
      if (state.status) {
        return Response.json({}, { status: state.status });
      }
      const headers = { etag: state.etag };
      return known === state.etag
        ? new Response(null, { status: 304, headers })
        : Response.json({ jobs: [state.etag] }, { headers });
    }
  );

  return asked;
};

it('reuses the last answer of a list on a 304, unharmed by what a page did to it', async t => {
  const state = { etag: 'W/"one"' };
  const asked = daemon(t, state);
  const first = await api.get('/jobs?case=reuse');
  first.jobs.push('added by the page');
  const again = await api.get('/jobs?case=reuse');
  state.etag = 'W/"two"';
  const changed = await api.get('/jobs?case=reuse');

  assert.deepEqual(again, { jobs: ['W/"one"'] });
  assert.deepEqual(changed, { jobs: ['W/"two"'] });
  assert.deepEqual(asked, [null, 'W/"one"', 'W/"one"']);
});

it('does not keep a versioned setting, nor anything once the session ended', async t => {
  /** @type {{ etag: string, status?: number }} */
  const state = { etag: '"3"' };
  const asked = daemon(t, state);
  await api.get('/settings/swarm');
  await api.get('/settings/swarm');
  assert.deepEqual(asked, [null, null]);

  state.etag = 'W/"list"';
  await api.get('/jobs?case=session');
  state.status = 401;
  await assert.rejects(api.get('/status'));
  delete state.status;
  const list = await api.get('/jobs?case=session');

  assert.deepEqual(list, { jobs: ['W/"list"'] });
  assert.equal(asked.at(-1), null);
});
