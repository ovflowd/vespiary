import assert from 'node:assert/strict';
import { it } from 'node:test';

import { api } from '../api.mjs';
import {
  keepKeys,
  keyHeaders,
  liveProtocols,
  pageKey,
  viewUrl,
} from '../page-key.mjs';

it('sends what the last answer that set the cookie carried, and only then', () => {
  assert.deepEqual(keyHeaders(), {});
  assert.deepEqual(liveProtocols(), ['vespiary']);
  assert.equal(viewUrl('/events'), '/api/v1/events');

  keepKeys(
    new Headers({ 'x-vespiary-key': 'page', 'x-vespiary-view': 'reads' })
  );
  // Any other answer changes nothing.
  keepKeys(new Headers());

  assert.equal(pageKey(), 'page');
  assert.deepEqual(keyHeaders(), { 'x-vespiary-key': 'page' });
  assert.deepEqual(liveProtocols(), ['vespiary', 'vespiary.key.page']);
  assert.equal(viewUrl('/events'), '/api/v1/events?view=reads');
  assert.equal(
    viewUrl('/jobs/a/log?follow=1'),
    '/api/v1/jobs/a/log?follow=1&view=reads'
  );
});

it('takes them from the sign-in answer and sends the key on the next request', async t => {
  /** @type {Record<string, string>[]} */
  const sent = [];
  t.mock.method(
    globalThis,
    'fetch',
    async (
      /** @type {string} */ _url,
      /** @type {{ headers: Record<string, string> }} */ init
    ) => {
      sent.push(init.headers);

      return new Response(null, {
        status: 204,
        headers: { 'x-vespiary-key': 'signed-in' },
      });
    }
  );

  await api.post('/auth/login/verify', {});
  await api.post('/auth/logout', {});

  assert.equal(sent[1]?.['x-vespiary-key'], 'signed-in');
});
