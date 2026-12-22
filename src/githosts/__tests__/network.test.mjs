import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { it, mock } from 'node:test';

let status = 200;

mock.module('node:dns/promises', {
  namedExports: { lookup: async () => [{ address: '8.8.8.8', family: 4 }] },
});
mock.module('node:https', {
  namedExports: {
    /**
     * Answer with an empty response of the current status.
     * @param {URL} _url - Requested endpoint
     * @param {object} _options - Request options
     * @param {(response:object)=>void} answer - Response handler
     */
    request: (_url, _options, answer) =>
      Object.assign(new EventEmitter(), {
        end: () =>
          answer({
            statusCode: status,
            headers: {
              location: 'https://logs.example.org/file',
              etag: '"v1"',
            },
            destroy: () => {},
            async *[Symbol.asyncIterator]() {},
          }),
      }),
  },
});

const { guardedFetch } = await import('../network.mjs');

it('passes a not-modified answer through and refuses redirects', async () => {
  const fetch = guardedFetch([]);
  status = 304;
  const response = await fetch('https://git.example.test/issues');
  assert.equal(response.status, 304);
  assert.equal(response.body, null);
  assert.equal(response.headers.get('etag'), '"v1"');
  status = 302;
  const redirect = await fetch('https://git.example.test/logs', {
    redirect: 'manual',
  });
  assert.equal(redirect.status, 302);
  assert.equal(
    redirect.headers.get('location'),
    'https://logs.example.org/file'
  );
  await assert.rejects(() => fetch('https://git.example.test/issues'), {
    code: 'E_INVALID',
  });
});
